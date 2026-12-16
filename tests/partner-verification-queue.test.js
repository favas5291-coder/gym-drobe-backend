"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const models = require("../models/PartnerImport");
const { Connection, Listing, Job, Failure, PreviewFailure, Audit } = models;
const Supplier = require("../models/Supplier");
const Product = require("../models/Product");
const { enqueue, tick } = require("../utils/partner/worker");
const { classify, describe, recoverLegacy, resume } = require("../utils/partner/verificationQueue");

test("connection outcomes distinguish absent catalogues, access, temporary delays and item failures", () => {
  assert.equal(classify(Error("No supported catalogue found. Connect an authorized feed.")), "no-catalogue");
  assert.equal(classify({ code: "ROBOTS_DENIED" }), "needs-access");
  assert.equal(classify({ httpStatus: 403 }), "needs-access");
  assert.equal(classify({ httpStatus: 429, retryAfterMs: 90000 }), "unreachable");
  assert.equal(classify(Error("No structured products found.")), "empty");
  assert.equal(classify(Error("Pagination did not advance.")), "partial");
});

const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("private verification from a new source, resumed jobs and safe targeted retries on a disposable replica", {
  skip: !port && "Set GYMDROBE_WATCHDOG_MONGO_PORT to a disposable localhost rs0 replica port.",
}, async t => {
  assert.match(port, /^\d{4,5}$/);
  assert.equal(mongoose.connection.readyState, 0);
  const db = "gymdrobe_fixture_verification_queue_" + randomBytes(8).toString("hex");
  const uri = "mongodb://127.0.0.1:" + port + "/" + db + "?replicaSet=rs0&directConnection=true";
  const connect = () => mongoose.connect(uri, { serverSelectionTimeoutMS: 3500 });
  await connect();
  t.after(async () => {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await Promise.all([...Object.values(models), Supplier, Product].map(model => model.init()));
  const actor = new mongoose.Types.ObjectId(), supplier = new mongoose.Types.ObjectId();
  await Supplier.collection.insertOne({ _id: supplier, name: "Controlled supplier", status: "active",
    verification: { status: "verified" }, fulfillment: { dispatchToCustomer: true } });
  const bad = msg => Object.assign(Error(msg), { status: 400 });
  const handlers = {};
  require("../routes/repairRoutes")({ post(path, fn) { handlers[path] = fn; } }, fn => fn, bad);
  const call = (source, route = "verify", extra = {}) => handlers["/repair/" + route]({
    user: { _id: actor }, body: { source: String(source._id), revision: source.configurationRevision, ...extra },
  });
  const create = (slug, setup = {}) => Connection.create({
    origin: "https://" + slug + ".example.com", supplier, platform: "", interval: 0,
    autoPublish: true, releaseWhenReady: true, logoCheckedAt: new Date(), ...setup,
  });
  const product = id => ({
    id, name: "Product " + id, brand: "Example", category: "Bag", url: "/p/" + id,
    inventoryUrl: "/inventory/" + id, fulfillmentReady: true, currency: "INR", mrp: 2500,
    images: ["/bag.webp"],
    variants: [{ id: id + "-S", size: "S", color: "Black", stock: 2, sourcePrice: 500 }],
  });
  const response = (body, type = "application/json") =>
    ({ buffer: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)), type });
  const read = rows => async (source, url) => {
    const path = new URL(url, source.origin).pathname;
    if (path === "/robots.txt") return response("User-agent: *\nAllow: /", "text/plain");
    if (path === "/") return response('<link rel="product-feed" href="/catalogue.json">', "text/html");
    if (path !== "/catalogue.json") throw Error("Unexpected request: " + path);
    return response({ total: rows.length, products: rows });
  };
  const finish = async (id, reader) => {
    for (let i = 0; i < 10; i++) {
      const job = await Job.findById(id);
      if (!job.active) return job;
      await Job.updateOne({ _id: id }, { $set: { due: new Date(0) } });
      await tick(reader, "inventory");
      await tick(reader, "pricing");
    }
    throw Error("Job did not finish");
  };
  const first = await create("new");
  const fresh = [product("one"), product("two")];
  await t.test("an unreadable policy can be rechecked once for a private import, a policy denial cannot", async()=>{
    const c=await create("migration",{configuredBy:actor,mrpDraft:{mode:"auto",id:"private",check:"failed"}});
    const health=require("../utils/partner/sourceHealth");
    const outcome={issue:"needs-access",active:false,observedRevision:0};
    const scanError="Cannot confirm website crawl permission. Use an official partner feed.";
    assert.equal(await health.recover(c,{...outcome,scanError:"Partner robots policy excludes this page."},read(fresh)),undefined);
    assert.deepEqual(await health.recover(c,{...outcome,scanError},read(fresh)),{valid:true,queued:true});
    const active=await Job.findOne({connection:c._id,active:true});
    assert.equal(active.mode,"prepare");
    assert.equal((await finish(active._id,read(fresh))).inspectedProducts,2);
    assert.equal(await health.recover(c,{...outcome,scanError},read(fresh)),undefined);
    assert.equal(await Product.countDocuments(),0);
  });
  await t.test("anonymous root feed recovers through private website discovery, retaining the saved connection", async()=>{
    const c=await create("root",{platform:"feed",feed:"https://root.example.com/"});
    const a=await call(c);
    const result=await finish(a.job,read(fresh));
    assert.equal(result.inspectedProducts,2,result.scanError);
    const saved=await Connection.findById(c._id);
    assert.equal(saved.feed,c.origin+"/");
    assert.equal(saved.lastReadable.type,"website");
    assert.ok(saved.lastReadable.fields.includes("variants"));
    assert.equal(await Product.countDocuments(),0);
  });
  await t.test("expired price evidence cannot block the private inventory scan or authorize a live change", async()=>{
    const c=await create("book",{mrpDraft:{mode:"feed",until:0,id:"expired",check:"pending"}});
    const a=await call(c);
    const result=await finish(a.job,read(fresh));
    assert.equal(result.inspectedProducts,2,result.scanError);
    assert.equal(result.issue,"mrp-source");
    assert.equal(result.stage,"verification");
    const saved=await Connection.findById(c._id);
    assert.equal(saved.mrpDraft.check,"partial");
    assert.equal(saved.lastReadable.valid,true);
    assert.equal(saved.lastGoodVerification?.at,undefined);
    assert.equal(await Product.countDocuments(),0);
  });
  await t.test("one action detects the advertised feed, verifies privately and imports no duplicates", async () => {
    const [a, b] = await Promise.all([call(first), call(first, "prepare")]);
    assert.equal(String(a.job), String(b.job));
    const result = await finish(a.job, read(fresh));
    assert.equal(result.status, "completed", result.scanError);
    assert.equal(result.methodA, 2);
    assert.equal(result.methodB, 0);
    assert.equal(result.mrpVerified, 2);
    assert.equal(result.published, 0);
    const saved = await Connection.findById(first._id);
    assert.equal(saved.platform, "feed");
    assert.equal(saved.feed, first.origin + "/catalogue.json");
    assert.equal(saved.mrpDraft.check, "complete");
    assert.equal(saved.mrpPolicy, undefined);
    assert.equal(saved.lastStockSync, undefined);
    assert.equal(saved.lastGoodVerification.products, 2);
    assert.equal(await Product.countDocuments(), 0);
    const preview = await call(first, "preview");
    assert.equal(preview.mrp.verified, 2);
    assert.equal(preview.rows.length, 2);
    const again = await call(first, "prepare");
    await finish(again.job, read(fresh));
    assert.equal(await Listing.countDocuments({ connection: first._id }), 2);
    assert.equal(await Product.countDocuments(), 0);
  });
  await t.test("a private preview cannot opt a saved brand into importing new products on sync", async () => {
    const c = await create("private", { importNew: false, awaitingPublication: false });
    const preview = await call(c);
    const rows = [product("private-only")];
    await finish(preview.job, read(rows));
    const filter = { connection: c._id, externalId: "private-only" };
    const before = await Listing.findOne(filter).lean();
    assert.ok(before.prepared);
    const refresh = await enqueue(c._id, "sync", actor);
    await finish(refresh._id, read(rows));
    const after = await Listing.findOne(filter).lean();
    assert.equal(after.product, undefined);
    assert.equal(after.source, undefined);
    assert.deepEqual(after.prepared, before.prepared);
    assert.equal(await Product.countDocuments(), 0);
  });
  await t.test("empty scan preserves the last good results and never pretends to succeed", async () => {
    const job = await call(first);
    const result = await finish(job.job, read([]));
    assert.equal(result.issue, "empty");
    assert.equal(result.status, "partial");
    const saved = await Connection.findById(first._id);
    const state = await describe(saved, result);
    assert.equal(state.lastGood.products, 2);
    assert.equal(saved.mrpDraft.check, "partial");
    assert.equal(await Listing.countDocuments({ connection: first._id }), 2);
  });
  await t.test("join the current import and resume one verification after restart on two workers", async () => {
    const c = await create("join", { awaitingPublication: true, autoPublish: false });
    const current = await enqueue(c._id, "import", actor);
    const [a, b] = await Promise.all([call(c), call(c, "prepare")]);
    assert.ok(a.followUp && b.joined);
    assert.equal(String(a.job), String(current._id));
    const result = await finish(current._id, read([product("three")]));
    assert.equal(result.failed, 0, result.issues.join(", "));
    await mongoose.disconnect();
    await connect();
    await Promise.all([resume(), resume()]);
    const jobs = await Job.find({ connection: c._id, mode: "prepare" });
    assert.equal(jobs.length, 1);
    assert.equal((await finish(jobs[0]._id, read([product("three")]))).mrpVerified, 1);
    await resume();
    assert.equal(await Job.countDocuments({ connection: c._id }), 2);
    assert.equal(await Audit.countDocuments({ connection: c._id, type: "verification-resumed" }), 1);
    assert.equal((await Connection.findById(c._id)).mrpDraft.check, "complete");
  });
  await t.test("private row failures cannot block checkout or clear real failures", async () => {
    const next = await call(first);
    const row = await Listing.findOne({ connection: first._id, externalId: "one" });
    const badRow = { ...product("two"), url: "http://invalid.example.com" };
    const result = await finish(next.job, read([product("one"), badRow]));
    assert.equal(result.failed, 1);
    assert.equal(result.inspectedProducts, 1);
    assert.equal(await Failure.countDocuments({ connection: first._id }), 0);
    assert.equal(await PreviewFailure.countDocuments({ connection: first._id, open: true }), 1);
    const before = await Listing.findById(row._id);
    const retry = await call(first, "retry");
    const after = await finish(retry.job, read(fresh));
    assert.equal(after.inspectedProducts, 1);
    assert.equal(after.mode, "prepare");
    assert.equal(await PreviewFailure.countDocuments({ connection: first._id, open: true }), 0);
    assert.deepEqual((await Listing.findById(row._id)).updatedAt, before.updatedAt);
    await assert.rejects(call(first, "retry"), /no failed items/);
  });
  await t.test("failed live imports retry only the defective identity and preserve publication holds", async () => {
    const c = await create("liverepair", { awaitingPublication: true, autoPublish: false });
    const job = await enqueue(c._id, "import", actor);
    const result = await finish(job._id, read([product("good"), { ...product("broken"), url: "http://invalid.example.com" }]));
    assert.equal(result.failed, 1);
    const good = await Listing.findOne({ connection: c._id, externalId: "good" });
    const retry = await call(c, "retry");
    const after = await finish(retry.job, read([product("good"), product("broken")]));
    assert.equal(after.mode, "retry");
    assert.equal(after.inspectedProducts, 1);
    assert.equal(after.published, 0);
    assert.deepEqual((await Listing.findById(good._id)).updatedAt, good.updatedAt);
    assert.equal(await Failure.countDocuments({ connection: c._id, open: true }), 0);
    assert.equal(await Listing.countDocuments({ connection: c._id }), 2);
  });
  await t.test("a feed cleared through PATCH queues detection and one verification", async () => {
    const c = await create("clear", { platform: "feed", feed: "https://clear.example.com/old",
      autoPublish: false, awaitingPublication: true });
    const patch = require("../routes/partnerRoutes").router().stack.find(x =>
      x.route?.path === "/:id" && x.route?.methods?.patch).route.stack.at(-1).handle;
    let body;
    await patch({ body: { feed: "", revision: 0 }, user: { _id: actor }, params: { id: String(c._id) } },
      { json(result) { body = result; }, status() { return this; } });
    assert.equal(body.success, true, body.message);
    const edit = await Connection.findById(c._id);
    assert.equal(edit.platform, "");
    assert.equal(edit.configurationRevision, 1);
    const queued = await call(edit);
    assert.equal(queued.followUp, true);
    const readNew = read([product("four")]);
    await finish(queued.job, readNew);
    await resume();
    const followUp = await Job.findOne({ connection: c._id, mode: "prepare" });
    assert.equal((await finish(followUp._id, readNew)).mrpVerified, 1);
    assert.equal((await Connection.findById(c._id)).feed, c.origin + "/catalogue.json");
  });
  await t.test("fresh failed legacy drafts recover exactly once, never bypass changed settings, access or holds", async () => {
    const setup = async (slug, changes) => {
      const c = await create(slug, { configuredBy: actor, mrpDraft: { check: "failed", mode: "auto" }, ...changes });
      const failed = await Job.create({ connection: c._id, mode: "prepare", active: false, attempts: 1,
        status: "needs-review", createdBy: actor, scanFinishedAt: new Date(),
        scanError: "Connect the brand before verifying prices." });
      await Audit.create({ connection: c._id, job: failed._id, type: "mrp-verification", actor });
      return c;
    };
    const normal = await setup("legacy");
    await setup("denied-before", { lastError: "Forbidden" });
    await setup("changed", { configurationRevision: 1 });
    await setup("held", { paused: true });
    const manual = await setup("manual");
    await Listing.create({ connection: manual._id, externalId: "held", publicationHold: true });
    await Promise.all([recoverLegacy(), recoverLegacy()]);
    const jobs = await Job.find({ active: true });
    assert.equal(jobs.length, 1);
    assert.ok(jobs[0].connection.equals(normal._id));
    assert.equal((await finish(jobs[0]._id, read(fresh))).mrpVerified, 2);
    await recoverLegacy();
    assert.equal(await Job.countDocuments({ active: true }), 0);
    assert.equal(await Audit.countDocuments({ type: "verification-recovery" }), 1);
  });
  await t.test("manual pause, stale requests and clearing a feed while detection is in flight", async () => {
    const paused = await create("manualpause", { paused: true });
    await assert.rejects(call(paused, "prepare"), /Resume/);
    await assert.rejects(call(first, "verify", { revision: 1 }), /Refresh/);
    const edit = await create("edited");
    const queued = await call(edit);
    const changed = await finish(queued.job, async (source, url, ...rest) => {
      if (new URL(url, source.origin).pathname === "/") {
        await Connection.updateOne({ _id: edit._id }, {
          $set: { platform: "feed", feed: edit.origin + "/edited" }, $inc: { configurationRevision: 1 },
        });
      }
      return read(fresh)(source, url, ...rest);
    });
    assert.equal(changed.issue, "changed");
    assert.equal((await Connection.findById(edit._id)).feed, edit.origin + "/edited");
    assert.equal(await Listing.countDocuments({ connection: edit._id }), 0);
  });
  await t.test("unsupported and prohibited sources stop while interruption is retryable", async () => {
    for (const [name, expected, attempts] of [["unsupported", "no-catalogue", 1], ["denied", "needs-access", 1], ["offline", "unreachable", 3]]) {
      const c = await create(name);
      const queued = await call(c);
      const result = await finish(queued.job, async (_, url) => {
        if (url.endsWith("robots.txt")) return response("User-agent: *\nAllow: /", "text/plain");
        if (name === "denied") throw Object.assign(Error("Forbidden"), { httpStatus: 403 });
        if (name === "offline") throw Object.assign(Error("Rate limited"), { httpStatus: 429, retryAfterMs: 5000 });
        throw Error("No supported catalogue found.");
      });
      assert.equal(result.issue, expected);
      assert.equal(result.attempts, attempts);
      assert.equal(result.active, false);
      assert.equal((await Connection.findById(c._id)).lastStockSync, undefined);
    }
  });
});
