"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const { Connection, Job, Listing, Audit, Failure, Operator } = require("../models/PartnerImport");
const Product = require("../models/Product");
const Supplier = require("../models/Supplier");
const { filters, report, summary } = require("../utils/operations/marketplace");
const { incoming, item } = require("../utils/operations/marketplaceSnapshot");
const { day } = require("../utils/operations/ledger");

const now = new Date("2026-12-16T05:00:00Z");
const midnight = new Date("2026-12-15T18:30:00Z");
const yesterday = new Date(+midnight - 1);
const brand = "b".repeat(24), other = "c".repeat(24);

test("calendar periods use IST and bound valid custom dates, filters and pagination", () => {
  assert.deepEqual(filters({}, now).since, midnight);
  assert.deepEqual(filters({ period: "yesterday" }, now).until, midnight);
  assert.equal(+filters({ period: "7d" }, now).since, +midnight - 6 * day);
  assert.equal(+filters({ period: "30d" }, now).since, +midnight - 29 * day);
  const range = { period: "custom", from: "2024-01-01", to: "2024-12-31" };
  const dates = filters(range, now);
  assert.equal(dates.until - dates.since, 366 * day);
  assert.deepEqual(filters({ ...range, from: "2026-12-16", to: "2026-12-16" }, now).until, now);
  for (const invalid of [
    { period: "custom" }, { ...range, from: "2024-02-30" }, { ...range, from: "2023-12-31" },
    { ...range, from: "2025-01-01" }, { ...range, from: "2026-12-16", to: "2026-12-17" },
    { restriction: "constructor" }, { method: "bogus" }, { search: "s".repeat(101) },
    { search: ["cap"] }, { search: "cap\n" }, { job: "123" }, { job: { $ne: "x" } },
    { metric: "constructor" }, { period: "future" }, { active: "true" }, { brand: "bad" },
    { brand: { $ne: "x" } }, { metric: ["added"] }, { page: "0" }, { page: "9999999" },
  ]) assert.throws(() => filters(invalid, now), { filter: true });
});

test("adding now uses the leased worker batch, skips duplicates, review jobs and recurring checks", async () => {
  const job = { _id: "j", status: "running", active: true, mode: "import", offset: 1,
    rows: Array.from({ length: 28 }, (_, i) => ({ name: "New " + i, id: i })),
    leaseUntil: new Date(+now + 1000) };
  job.rows[2].discontinued = true;
  job.rows[3].publicationRestricted = true;
  job.rows[4].id = 1; // duplicate
  job.rows[5] = {}; // invalid supplier identity
  const staged = (patch, source = {}) =>
    incoming(source, { ...job, ...patch }, new Set(["6"]), null, now);
  const found = await staged({});
  assert.equal(found.filter(x => x.state === "adding").length, 20);
  assert.deepEqual(found.filter(x => x.state === "queued").map(x => x.id), ["j-26", "j-27"]);
  assert.equal((await staged({ mode: "sync" }, { importNew: true })).length, 22);
  assert.ok((await staged({ leaseUntil: now })).every(x => x.state === "queued"));
  for (const skipped of [{ mode: "prepare" }, { mode: "publish" }, { mode: "sync" }, { mode: "retry" },
    { mode: "activate" }, { active: false }, { activeOnly: true }, { existingOnly: true }, { status: "paused" }])
    assert.deepEqual(await staged(skipped), []);
  assert.deepEqual(await staged({}, { paused: true }), []);
});

function fixtures() {
  const brands = [brand, other].map(id => ({
    id, name: "Brand " + id[0], candidates: [],
    status: { active: id === brand, adding: 0, queued: 0 }, source: { ready: [{}], supplier: "s" },
  }));
  const data = { asOf: now, brands, listings: new Map(), products: new Map(), operators: [], failures: [] };
  function add(id, product = {}, listing = {}) {
    data.listings.set(id, { externalId: id, connection: brand, product: id, publicationState: "published",
      lastVerified: midnight, inventory: { state: "in" }, hasInventory: true, ...listing });
    data.products.set(id, item({ _id: id, partnerListing: id, supplier: "s", isActive: true,
      price: 499, createdAt: yesterday, name: "Product " + id,
      availabilityOptions: [{ available: true, remaining: 1, size: "S" }, { available: true, remaining: 0, size: "M" }],
      variantPrices: ["S", "M"].map(size => ({ size, customerUnitAmount: 49900 })), ...product }));
  }
  const view = (query = {}) => summary(data, filters(query, now), new Map());
  return { data, add, view };
}

test("drilldowns match current orderability, partial holds, stale previews, reservations and failed links", () => {
  const { data, add, view } = fixtures();
  add("cap", { createdAt: midnight }, { mrpMissing: true }); // A restricted size does not pause the other.
  add("sold", { stockStatus: "out-of-stock" }, { inventory: { state: "out" } });
  add("noDelivery", { delivery: { available: false } });
  add("preview", { isActive: false, catalogueOnly: true, previewStatus: { expires: +yesterday } },
    { publicationState: "blocked", mrpMissing: true, problem: "Verified MRP is missing" });
  add("wrongLink", { partnerListing: "other" });
  add("discontinued", { partnerArchived: true }, { discontinued: true });
  add("failed", {}, { connection: other, verificationError: "hidden private details" });
  data.failures.push({ _id: "x", connection: other, identity: "failed" },
    { _id: "y", connection: other, identity: "private URL" });
  const { counts } = view();
  assert.deepEqual(counts, {
    brands: 2, discovered: 7, imported: 5, visible: 5, added: 1, queued: 0, adding: 0,
    shoppable: 1, variants: 1, sold: 1, held: 5, attention: 6, errors: 3, unknown: 2, mrp: 2,
    inspected: 7, activated: 0, updated: 0,
  });
  assert.equal(view({ brand }).counts.errors, 1);
  assert.equal(view({ active: "1" }).counts.discovered, 6);
  assert.equal(view({ active: "1" }).brands.length, 2);
  assert.equal(view({ period: "yesterday" }).counts.added, 4);
  assert.equal(view({ period: "yesterday" }).counts.shoppable, 1);
  for (const metric of Object.keys(counts).filter(x => x !== "brands")) {
    const result = view({ metric });
    assert.equal(result.detail.total, counts[metric], metric);
    assert.doesNotMatch(JSON.stringify(result), /private|customerUnitAmount|verificationError|inventoryUrl/);
  }
  const queued = view({ metric: "errors" }).detail.rows.find(x => x.id === "wrongLink");
  assert.equal(queued.productId, null);
  assert.equal(queued.visible, false);
  assert.equal(view({ metric: "shoppable" }).detail.rows[0].variants, 1);
  add("legacy", { variantPrices: undefined });
  assert.equal(view().counts.variants, null); // unknown cannot silently become zero
});

test("product and SKU filters use literal matches and never serialize supplier keys", () => {
  const { add, data, view } = fixtures();
  const job = "d".repeat(24);
  add("cap", {}, { mrpMissing: true, identityKeys: ["sku:000-PRIVATE"], importMethod: "page", lastSeen: job });
  add("t-shirt", {}, { importMethod: "bulk", lastSeen: job });
  data.brands[0].status.id = job;
  data.brands[0].candidates.push({ id: "pending", name: "Incoming", identityKeys: ["sku:000-PRIVATE2"],
    state: "adding", method: "page" });
  const match = view({ job, search: "000-private", method: "page", metric: "adding" });
  assert.equal(match.counts.adding, 1);
  assert.equal(match.counts.shoppable, 1);
  assert.equal(match.detail.total, 1);
  assert.doesNotMatch(JSON.stringify(match), /private|identityKeys/i);
  const held = view({ search: "CAP", restriction: "mrp", metric: "attention" });
  assert.equal(held.counts.attention, 1);
  assert.equal(held.counts.shoppable, 1);
  assert.equal(held.detail.rows[0].method, "page");
  assert.equal(held.detail.rows[0].owner, "Sales activation lead");
  assert.match(held.jobs[0].nextAction, /verified brand price list.*1 item/);
  data.brands[0].source.job = { issue: "needs-access", scanError: "secret" };
  const next = view().jobs[0].nextAction;
  assert.match(next, /official catalogue/);
  assert.doesNotMatch(next, /secret/);
  assert.equal(view({ job: other }).counts.discovered, 0);
  assert.equal(view({ search: ".*" }).counts.discovered, 0);
  assert.equal(view({ method: "bulk" }).counts.discovered, 1);
});

test("drilldown pages have a stable tie breaker, a bounded response and no overlap", () => {
  const { add, view } = fixtures();
  for (let i = 0; i < 43; i++) add(String(i));
  const pages = ["1", "2", "9999"].map(page => view({ page, metric: "visible" }).detail);
  assert.deepEqual(pages.map(p => [p.page, p.pages, p.rows.length]), [[1, 3, 20], [2, 3, 20], [3, 3, 3]]);
  assert.equal(new Set(pages.flatMap(p => p.rows.map(row => row.id))).size, 43);
});

const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("replica snapshot and incremental updates distinguish imports from activations and expire stalled work", {
  skip: !port && "Set GYMDROBE_WATCHDOG_MONGO_PORT to a disposable localhost rs0 replica port.",
}, async () => {
  assert.match(port, /^\d{4,5}$/);
  assert.equal(mongoose.connection.readyState, 0);
  const db = "gymdrobe_fixture_activity_" + randomBytes(8).toString("hex");
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + db + "?replicaSet=rs0&directConnection=true",
    { serverSelectionTimeoutMS: 3000 });
  try {
    const id = () => new mongoose.Types.ObjectId();
    const supplier = id(), connection = id(), product = id(), listing = id();
    const then = new Date(+now - 180000);
    await Promise.all([Connection, Job, Listing, Audit, Operator, Product, Failure, Supplier].map(m => m.init()));
    await Supplier.collection.insertOne({ _id: supplier, status: "active",
      verification: { status: "verified" }, fulfillment: { dispatchToCustomer: true } });
    const origin = "https://private.example";
    await Connection.collection.insertOne({ _id: connection, credential: "private", origin, supplier, brand: "Test",
      lastStockSync: then, syncPrice: true, syncStock: true, interval: 5 });
    await Listing.collection.insertOne({ _id: listing, connection, product, externalId: "cap",
      canonical: origin + "/cap", identityKeys: ["sku:C"], source: { name: "Cap", inventoryUrl: origin },
      lastVerified: then, inventory: { state: "in" }, publicationState: "published" });
    await Product.collection.insertOne({ _id: product, partnerListing: listing, supplier, isActive: true,
      stockStatus: "in-stock", price: 499, createdAt: then, availabilityOptions: [{ available: true, remaining: 1 }],
      variantPrices: [{ customerUnitAmount: 49900 }] });
    await Job.collection.insertOne({ connection, active: true, status: "running", mode: "import",
      lease: "private", leaseUntil: new Date(+now + 6000), scanStartedAt: then, inspectedProducts: 1,
      activatedProducts: 1, activatedVariants: 1, staged: { rows: [
        { id: "new", name: "Polo", url: origin + "/polo" }, { id: "cap" },
        { id: "rename", url: origin + "/cap" }, { id: "resku", sku: "C" },
      ] } });
    await Audit.collection.insertMany(["first-activation", "purchase-recovered", "updated", "updated"]
      .map(type => ({ connection, listing, type, createdAt: then })));
    await Operator.collection.insertOne({ _id: "inventory", heartbeat: now });
    const result = await report({ metric: "adding" }, now);
    assert.equal(result.jobs[0].state, "running");
    assert.equal(result.jobs[0].activatedVariants, 1);
    assert.equal(result.workers[0].status, "Active");
    assert.equal(result.counts.adding, 1);
    assert.equal(result.counts.activated, 1);
    assert.equal(result.counts.added, 1);
    assert.equal(result.counts.variants, 1);
    assert.equal(result.counts.updated, 1);
    assert.equal(result.detail.rows[0].name, "Polo");
    assert.doesNotMatch(JSON.stringify(result), /private|"supplier":|credential|customerUnitAmount/i);
    const at = new Date(+now + 3000);
    await Product.collection.updateOne({ _id: product }, { $set: { "delivery.available": false, updatedAt: at } });
    await Audit.collection.insertOne({ type: "updated", listing, connection, createdAt: now });
    const blocked = await report({ metric: "updated" }, at);
    assert.equal(blocked.counts.shoppable, 0);
    assert.equal(blocked.counts.activated, 1);
    assert.deepEqual(blocked.detail.rows[0].at, now);
    await Listing.collection.updateOne({ _id: listing }, { $set: { mrpMissing: true, updatedAt: at } });
    const stale = await report({}, new Date(+at + 3500));
    assert.equal(stale.jobs[0].state, "interrupted");
    assert.equal(stale.jobs[0].active, false);
    assert.equal(stale.counts.adding, 0);
    assert.equal(stale.counts.mrp, 1);
    const prior = await report({ period: "yesterday" }, new Date(+at + 3500));
    assert.equal(prior.counts.activated, 0);
    assert.equal(prior.counts.added, 0);
  } finally {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
