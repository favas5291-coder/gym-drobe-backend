"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const models = require("../models/PartnerImport");
const { Connection, Listing, Job, Reservation, Audit } = models;
const Supplier = require("../models/Supplier");
const Product = require("../models/Product");
const { enqueue, tick } = require("../utils/partner/worker");
const { inspect, compare } = require("../utils/partner/importSafety");
const routes = require("../routes/importBatches");
const id = () => new mongoose.Types.ObjectId();
const examples = Array.from({ length: 8 }, (_, i) => ({
  id: "row-" + i, name: "Product " + i, brand: "Example", category: "Bag",
  url: "/p/" + i, inventoryUrl: "/inventory/" + i, fulfillmentReady: true,
  currency: "INR", mrp: 2500, images: ["/bag.webp"], description: "First",
  variants: [{ id: i + "-S", size: "S", color: "Black", stock: 5, sourcePrice: 500 }],
}));
const revised = (row, patch) => ({ ...row, variants: [{ ...row.variants[0], ...patch }] });

test("feed drift holds price columns, mass unavailable updates, identity loss and wrong currency", () => {
  const prior = new Map(examples.map(row => [row.id, row]));
  const scan = patch => inspect(examples.map((row, i) => i === 7 ? row : revised(row, patch)), prior, "INR");
  for (const [patch, message] of [
    [{ stock: 0 }, /Stock dropped/], [{ sourcePrice: 800 }, /Widespread/],
    [{ sourcePrice: 50000 }, /price scale/], [{ currency: "USD" }, /Currency changed/],
    [{ sourcePrice: null }, /price missing/], [{ id: undefined }, /identifiers disappeared/],
  ]) {
    const results = scan(patch);
    assert.ok(results.slice(0, 7).every(x => message.test(x)), JSON.stringify(results));
    assert.equal(results[7], null);
  }
  assert.deepEqual(scan({ sourcePrice: 510 }), Array(8).fill(null));
  assert.equal(compare({ ...examples[0], discontinued: true }, examples[0], "INR").issue, undefined);
  const one = examples.map((row,i) => i === 0 ? revised(row,{stock:0}) : row);
  assert.deepEqual(inspect(one, prior, "INR"), Array(8).fill(null));
});

test("rollback plans protect a newer verification, manual changes and stock", () => {
  const job = id(), supplier = id(), listing = id();
  const event = { job, before: { name: "One", description: "Original", stock: 12 },
    after: { name: "Two", description: "Imported", stock: 4, isActive: true } };
  const row = { _id: listing, lastSeen: job };
  const product = { ...event.after, partnerListing: listing, supplier, name: "Edited", stock: 2 };
  const check = changes => routes.plan(event, { ...row, ...changes }, product, { supplier });
  assert.deepEqual(check({}).restore, ["description"]);
  assert.ok(check({}).protected.includes("stock"));
  assert.ok(check({}).protected.includes("name"));
  assert.deepEqual(check({ lastSeen: id() }).restore, []);
  assert.deepEqual(check({ publicationState: "protected" }).restore, []);
});

const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("transactional guard and batch undo on an isolated replica preserve later edits, orders and reservations", {
  skip: !port && "Set GYMDROBE_WATCHDOG_MONGO_PORT to a disposable localhost rs0 replica port.",
}, async t => {
  assert.match(port, /^\d{4,5}$/);
  assert.equal(mongoose.connection.readyState, 0);
  const db = "gymdrobe_fixture_batch_safety_" + randomBytes(8).toString("hex");
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + db + "?replicaSet=rs0&directConnection=true",
    { serverSelectionTimeoutMS: 3500 });
  t.after(async () => {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await Promise.all([...Object.values(models), Supplier, Product].map(model => model.init()));
  const actor = id(), supplier = id();
  await Supplier.collection.insertOne({ _id: supplier, name: "Controlled supplier", status: "active",
    verification: { status: "verified" }, fulfillment: { dispatchToCustomer: true } });
  const origin = "https://brand.example.com";
  const connection = await Connection.create({
    origin, supplier, platform: "feed", feed: origin + "/catalogue.json", interval: 0,
    autoPublish: true, releaseWhenReady: true, logoCheckedAt: new Date(), currency: "INR",
  });
  const run = async rows => {
    const job = await enqueue(connection._id, "import", actor);
    const read = async (source, url) => {
      const path = new URL(url, source.origin).pathname;
      if (path !== "/catalogue.json") throw Error("Unexpected request: " + path);
      return { buffer: Buffer.from(JSON.stringify({ total: rows.length, products: rows })), type: "application/json" };
    };
    for (let i = 0; i < 8; i++) {
      await Job.updateOne({ _id: job._id }, { $set: { due: new Date(0) } });
      await tick(read, "inventory");
      await tick(read, "pricing");
      const result = await Job.findById(job._id);
      if (!result.active) return result;
    }
    throw Error("Job did not finish");
  };
  const first = await run(examples);
  assert.equal(first.status, "completed", JSON.stringify([first.issues,first.scanError]));
  assert.equal(first.difference.added, 8);
  assert.deepEqual(first.difference.sample, { inspected: 5, valid: 5 });
  const unchanged = await run(examples);
  assert.equal(unchanged.difference.unchanged, 8);
  assert.equal(unchanged.difference.absent, 0);
  const broken = await run(examples.slice(0, 2));
  assert.equal(broken.status, "partial");
  assert.equal(broken.difference.held, 2);
  assert.equal(broken.difference.absent, null);
  const shifted = await run(examples.map(x => revised(x, { sourcePrice: 900 })));
  assert.equal(shifted.difference.held, 8);
  const zero = await run(examples.map(x => revised(x, { stock: 0 })));
  assert.equal(zero.difference.held, 8);
  assert.equal(await Product.countDocuments({ isActive: true, stock: 5, price: 550 }), 8);
  const modified = await run(examples.map((x,i) => i === 2 ? revised(x,{currency:"USD"}) :
    i === 1 ? revised(x,{sourcePrice:530}) : i === 0 ? { ...x, name: "Corrected", description: "New" } : x));
  assert.equal(modified.difference.changed, 2);
  assert.equal(modified.difference.held, 1);
  const handlers = {}, mount = (path, fn) => { handlers[path] = fn; };
  routes({ get: mount, post: mount }, fn => fn, message => Error(message));
  const req = { user: { _id: actor }, params: { id: String(connection._id) }, body: {} };
  const base = "/:id/import-batches";
  const latest = await handlers[base](req);
  assert.equal(latest.batches.length, 2);
  req.params.batch = String(latest.batches[0].id);
  const preview = async () => (await handlers[base + "/:batch"](req)).preview;
  const undo = () => handlers[base + "/:batch/undo"](req);
  assert.equal((await preview()).canUndo, false);
  await assert.rejects(undo, /pause/i);
  await Connection.updateOne({ _id: connection._id }, { $set: { paused: true } });
  req.body.token = (await preview()).token;
  const listing = await Listing.findOne({ externalId: "row-0" });
  const order = { _id: id(), product: listing.product, amount: 55000 };
  await mongoose.connection.collection("orders").insertOne(order);
  const reservation = await Reservation.create({ order: order._id, connection: connection._id,
    state: "held", items: [{ product: listing.product, qty: 1 }] });
  await Product.updateOne({ _id: listing.product }, { $set: { name: "Later manual edit", stock: 4, "variants.Black.S": 4 } });
  const edit = await Audit.findOne({ type: "updated", listing: listing._id }).sort({ _id: -1 });
  await assert.rejects(routes.undoEvent({ ...req, params: { ...req.params, event: edit.id } },
    message => Error(message)), /changed subsequently/i);
  assert.equal((await Product.findById(listing.product)).description, "New");
  await assert.rejects(undo, /batch changed/i);
  const refreshed = await preview();
  assert.ok(refreshed.canUndo);
  req.body.token = refreshed.token;
  const stats = await undo();
  assert.equal(stats.held, 1);
  assert.equal(stats.restored, 1);
  await assert.rejects(undo, /already reversed/i);
  const final = await Product.findById(listing.product).lean();
  assert.equal(final.name, "Later manual edit");
  assert.equal(final.description, "First");
  assert.equal(final.stock, 4);
  assert.equal(final.variants.Black.S, 4);
  const reversed = await Listing.findOne({ publicationHold: true });
  assert.equal(reversed.publicationState, "approval");
  assert.ok(reversed.reversedAt && reversed.verificationError);
  const publication = require("../utils/partner/publication");
  const inactive = await Product.findById(reversed.product);
  assert.equal(inactive.isActive, false);
  assert.equal(publication.decide(reversed, inactive, connection, { mode: "sync" }, "").active, false);
  assert.equal(publication.protectedListing(reversed, inactive, connection), false);
  const choices = [{ key: "reversed", listingId: reversed.id, reversed: true, issues: [] }];
  assert.equal(publication.selection(choices, new Set(), true).waiting.length, 0);
  assert.deepEqual(publication.selection(choices, new Set(["reversed"]), true).approved, [reversed.id]);
  assert.deepEqual(await mongoose.connection.collection("orders").findOne({ _id: order._id }), order);
  assert.equal((await Reservation.findById(reservation._id)).state, "held");
  assert.equal(await Audit.countDocuments({ type: "rollback" }), 2);
});
