"use strict";
// Only the quote boundary is synthetic. All incident reads, assignments,
// rechecks, audit records and transaction rollbacks use a disposable replica.
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const { Task, Event } = require("../../models/DepartmentCase");
const { Connection, Job, Audit, Listing } = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const { team, ids } = require("../../utils/operations/departments");
const dispatch = require("../../utils/operations/dispatch");
const minute = 60000;
const start = Date.now() - 2 * 86400000;
const at = minutes => new Date(start + minutes * minute);
const id = () => new mongoose.Types.ObjectId();
const source = (extra = {}) => Connection.create({
  brand: "Fixture", origin: "https://fixture.example.test", supplier: id(),
  lastStockSync: at(0), lastPriceSync: at(0), lastSuccess: at(0), interval: 0, ...extra,
});
const fakeQuote = (price = 1199) => async ({ items: [line] }) => ({
  quote: {
    inventoryReserved: false, deliveryReview: { available: true, ready: true, pincode: "673001" },
    pricing: { currency: "INR", finalTotal: price },
    items: [{ product: line.id, selectedColor: line.selectedColor, selectedSize: line.selectedSize,
      quantity: 1, price }],
  },
});

async function pass(now, verify = async () => { throw Error("No quote supplied"); }, rollback = false) {
  const plan = await dispatch.plan({ paymentsHealthy: true }, {}, now, verify);
  let result;
  await mongoose.connection.transaction(async session => {
    result = await dispatch.persist(plan, now, session);
    if (rollback) throw Error("Interrupted before commit");
  });
  return result;
}

async function evidence() {
  const brand = await source({ credential: "private-token" });
  const caseId = "mrp:" + brand._id;
  const read = () => Task.findById(caseId).lean();
  const held = { publicationState: "blocked", mrpMissing: true, problem: "A verified MRP is missing." };
  const [first, second] = await Listing.create(["one", "two"].map(externalId => ({
    connection: brand._id, externalId, ...held, product: id(), lastVerified: at(0),
    source: { variants: [{ id: externalId }], pageMrp: { checkedAt: +at(0), outcome: "missing", values: [] } },
  })));
  await pass(at(1));
  const assigned = await read();
  assert.equal(assigned.owner, team("activation").lead);
  assert.equal(assigned.state, "assigned");
  assert.equal(assigned.checks, 1);
  assert.equal(assigned.impact, 2);
  assert.equal(+assigned.dueAt, +at(1441));
  await pass(at(3));
  assert.equal((await read()).checks, 1, "Rereading the same snapshot cannot count twice");
  await Connection.updateOne({ _id: brand._id }, { lastPriceSync: at(5) });
  await Listing.updateMany({ connection: brand._id }, { "source.pageMrp.outcome": "failed" });
  await pass(at(6));
  assert.equal((await read()).checks, 1, "Failed retrieval cannot count as evidence");
  await Connection.updateOne({ _id: brand._id }, { lastPriceSync: at(10) });
  await Listing.updateMany({ connection: brand._id }, {
    "source.pageMrp.outcome": "missing", "source.pageMrp.checkedAt": +at(10),
  });
  const unchanged = await pass(at(11));
  assert.equal(unchanged.evidence, 1);
  assert.equal(unchanged.mrpBrands, 1);
  assert.equal(unchanged.mrpProducts, 2);
  const summary = await dispatch.summary(at(11));
  assert.equal(summary.stale, false);
  assert.equal(summary.cases[0].state, "evidence");
  assert.equal(summary.heads.find(head => head.id === "activation").open, 1);
  assert.ok(summary.heads.filter(head => head.id !== "activation").every(head => head.status === "No recent signal"));
  const activation = summary.heads.find(head => head.id === "activation");
  assert.equal(activation.status, "Needs review");
  assert.equal(+activation.lastWork, +at(11));
  assert.doesNotMatch(JSON.stringify(summary), /private-token|"(?:listings|pending|signature)":/);
  assert.equal((await dispatch.summary(at(18))).stale, true);
  assert.equal(await Task.countDocuments({ connection: String(brand._id) }), 1);
  assert.equal((await read()).checks, 2);
  await pass(at(1442));
  const overdue = await read();
  assert.equal(overdue.owner, team("activation").backup);
  assert.equal(overdue.escalated, true);
  assert.equal(overdue.state, "evidence");
  assert.equal((await pass(at(1443))).evidence, 1);
  assert.equal(await Event.countDocuments({ caseId, escalated: true }), 1);
  console.log("PASS two real checks, one brand case, single escalation and backup assignment");

  const option = { size: "M", color: "Lavender" };
  for (const row of [first, second]) {
    await Product.collection.insertOne({
      _id: row.product, partnerListing: row._id, productCode: String(row.product),
      sku: String(row.product), slug: String(row.product), isActive: true, price: 1199,
      sizes: ["M"], colors: ["Lavender"], variantPrices: [{ ...option, customerUnitAmount: 119900 }],
      availabilityOptions: [{ ...option, available: true, remaining: 1 }],
    });
  }
  const publish = listing => Listing.updateOne({ _id: listing._id }, {
    publicationState: "published", mrpMissing: false, problem: "",
    "source.pageMrp.values": [[listing.externalId, 1199]],
  });
  await publish(first);
  const verify = key => dispatch.verifyListing(key, fakeQuote());
  assert.equal(await dispatch.verifyListing(first._id, fakeQuote(1198)), false);
  assert.equal(await verify(first._id), true);
  await pass(at(1446), verify);
  const partial = await read();
  assert.equal(partial.impact, 1);
  assert.deepEqual(partial.listings, [String(second._id)]);
  assert.notEqual(partial.state, "resolved");
  await publish(second);
  await pass(at(1449), async () => false);
  const pending = await read();
  assert.equal(pending.state, "verifying");
  assert.deepEqual(pending.pending, [String(second._id)]);
  assert.ok(pending.nextTry > at(1449));
  let calls = 0;
  await pass(at(1450), async () => { calls++; return true; });
  assert.equal(calls, 0, "A failed quote must respect the persisted retry delay");
  for (const flags of [{}, { paymentsHealthy: false }]) {
    const plan = await dispatch.plan(flags, {}, pending.nextTry, async () => { calls++; return true; });
    const blocked = plan.find(change => change.row._id === caseId).row;
    assert.equal(blocked.state, "verifying");
    assert.deepEqual(blocked.pending, pending.pending);
    assert.equal(calls, 0, "No independent recovery without confirmed payment readiness");
  }
  await pass(pending.nextTry, verify);
  assert.equal((await read()).state, "resolved");
  assert.equal(await Event.countDocuments({ caseId, verified: true }), 1);
  await Listing.updateOne({ _id: second._id }, held);
  assert.equal((await pass(at(1600))).reopened, 1);
  const reopened = await read();
  assert.equal(reopened.reopens, 1);
  assert.equal(reopened.state, "assigned");
  assert.equal(reopened.verifiedAt, null);
  assert.equal(await Task.countDocuments({ connection: String(brand._id) }), 1);
  assert.equal(await Event.countDocuments({ caseId, reopened: true }), 1);
  const cycle = await dispatch.metrics({ $gte: at(0), $lt: at(1601) });
  assert.deepEqual(cycle, { caseOpened: 1, caseVerified: 1, caseReopened: 1, caseEscalated: 1 });
  const latest = await dispatch.summary(at(1601));
  assert.equal(latest.verified24h, 1);
  assert.equal(latest.reopened24h, 1);
  assert.equal(latest.heads.find(head => head.id === "activation").verified24h, 1);
  console.log("PASS partial repair, independent quote mismatch, backoff, verified closure and recurrence");
}

async function scheduling() {
  const old = at(0);
  const make = extra => source({ interval: 5, lastSuccess: old, repairEnabled: true, ...extra });
  const lost = await make({});
  const busy = await make({});
  await Job.collection.insertOne({ connection: busy._id, mode: "sync", active: true, status: "running" });
  const paused = await make({ paused: true });
  const future = await make({ nextRun: at(2000) });
  await make({ repairEnabled: false });
  await make({ failures: 1 });
  await assert.rejects(pass(at(1603), undefined, true), /Interrupted before commit/);
  assert.equal(await Audit.countDocuments({ type: "sync-wake-restored" }), 0);
  assert.equal((await Connection.findById(lost._id)).nextRun, undefined);
  assert.equal((await pass(at(1604))).restoredSchedules, 1);
  assert.equal(+(await Connection.findById(lost._id)).nextRun, +at(1604));
  assert.equal(+(await Connection.findById(future._id)).nextRun, +at(2000));
  assert.equal((await Connection.findById(paused._id)).nextRun, undefined);
  assert.equal((await Connection.findById(busy._id)).nextRun, undefined);
  await Connection.updateOne({ _id: lost._id }, { $unset: { nextRun: 1 } });
  assert.equal((await pass(at(1607))).restoredSchedules, 0);
  assert.equal(await Audit.countDocuments({ type: "sync-wake-restored" }), 1);
  const task = () => Task.findById("delayed:" + lost._id).lean();
  assert.equal((await task()).attempts, 1);
  await Connection.updateOne({ _id: lost._id }, { $set: {
    nextRun: at(1614), lastStockSync: at(1609), lastPriceSync: at(1609),
  } });
  await pass(at(1610));
  await pass(at(1611));
  assert.equal((await task()).state, "verifying", "A new schedule cannot prove a successful sync");
  await Connection.updateOne({ _id: lost._id }, { lastSuccess: at(1612) });
  await pass(at(1612));
  assert.equal((await task()).state, "resolved");
  console.log("PASS interrupted transaction rollback, single safe wake, duplicate fencing and verified success");
}

async function completePass() {
  const brand = await source({ platform: "shopify", currency: "INR", mrpRequired: true });
  const caseId = "mrp:" + brand._id;
  const { extract } = require("../../utils/partner/pageMrp");
  const listings = await Listing.create([1, 2].map(n => {
    const path = "/products/tee-" + n;
    const raw = { id: n, url: brand.origin + path, currency: "INR",
      description: "Training T-shirt", inventoryUrl: path + ".json",
      variants: [{ id: 101 + n, sku: "TS-" + n, size: "XL", color: "Blue", sourcePrice: 699 }] };
    raw.pageMrp = { ...extract("", raw, +at(1612)), matches: [String(101 + n)] };
    return { externalId: String(n), connection: brand._id, product: id(), publicationState: "blocked",
      problem: "A verified MRP is missing.", mrpMissing: true, lastVerified: at(1612),
      source: raw, applied: { coverage: { evidence: [], eligible: [] } } };
  }));
  const read = () => Task.findById(caseId).lean();
  const second = { _id: listings[1]._id };
  await Listing.updateOne(second, { "source.pageMrp.outcome": "failed" });
  await pass(at(1613));
  assert.equal((await read()).state, "assigned");
  assert.equal((await read()).checks, 0);
  await Listing.updateOne(second, { "source.pageMrp.outcome": "missing" });
  await pass(at(1614));
  const current = await read();
  assert.equal(current.state, "evidence");
  assert.equal(current.impact, 2);
  assert.equal(current.checks, 1);
  assert.equal(current.verifiedAt, null);
  await pass(at(1615));
  assert.equal(await Event.countDocuments({ caseId, state: "evidence" }), 1);
  assert.equal(await Listing.countDocuments({ connection: brand._id, publicationState: "blocked" }), 2);
  await Listing.updateOne(second, { verificationError: "timeout" });
  await pass(at(1616));
  assert.equal((await read()).state, "working", "A failure assigned to another team interrupts full coverage");
  console.log("PASS single complete MRP pass, missing evidence escalation, no duplicate notices or sales activation");
}

async function run() {
  const port = process.env.PARTNER_TEST_PORT;
  assert.match(port || "", /^\d{4,5}$/, "Set PARTNER_TEST_PORT to an isolated localhost replica port");
  const db = "gymdrobe_fixture_dispatch_" + randomBytes(10).toString("hex");
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + db + "?directConnection=true",
    { serverSelectionTimeoutMS: 3000 });
  try {
    assert.ok((await mongoose.connection.db.admin().command({ hello: 1 })).setName);
    await Promise.all([Task, Event, Job, Audit, Product, Connection, Listing].map(m => m.init()));
    await evidence();
    await scheduling();
    await completePass();
    assert.equal(ids.length, 20);
  } finally {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
