"use strict";
// Use only an isolated, randomly named loopback database. No supplier or payment calls.
const mongoose = require("mongoose");
const express = require("express");
const { randomBytes } = require("node:crypto");
const jwt = require("jsonwebtoken");
const assert = require("node:assert/strict");
const Order = require("../../models/Order");
const User = require("../../models/User");
const { Line } = require("../../models/ManualFulfilment");
const models = require("../../models/Operations");
const { tick } = require("../../utils/operations");
const supervisor = require("../../utils/operations/supervisor");
const { ids, team } = require("../../utils/operations/departments");
const { Connection, Job, Audit, Listing } = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const router = require("../../routes/operations");
const id = () => new mongoose.Types.ObjectId();

async function run() {
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  const name = "operations_" + randomBytes(8).toString("hex");
  const port = Number(process.env.PARTNER_TEST_PORT || 27157);
  await mongoose.connect(
    "mongodb://127.0.0.1:" + port + "/" + name + "?directConnection=true",
    { serverSelectionTimeoutMS: 3000 },
  );
  let server;
  try {
    await Promise.all(Object.values(models).map((m) => m.init()));
    const admin = id(),
      customer = id();
    await User.collection.insertMany([
      { _id: admin, role: "admin", email: "admin@example.test" },
      { _id: customer, role: "customer", email: "customer@example.test" },
    ]);
    const order = {
      _id: id(),
      orderNumber: "TEST-123",
      status: "delivered",
      metadata: { demo: false },
      user: customer,
      createdAt: new Date(),
      updatedAt: new Date(),
      items: [{ sourcing: { sourceUnitPaise: 169900 }, quantity: 1 }],
      pricing: { currency: "INR", finalTotal: 1799, shipping: 0 },
      payment: {
        method: "razorpay",
        status: "paid",
        amountsReconciled: true,
        grossCollected: 1799,
        amountPaid: 1799,
        refundedAmount: 0,
        amountDue: 0,
        transactionId: "test-private-tx",
      },
      shippingAddress: { name: "private-name" },
    };
    await Order.collection.insertMany([
      order,
      {
        ...order,
        _id: id(),
        orderNumber: "TEST-456",
        checkoutToken: "B",
        metadata: { demo: true },
      },
    ]);
    await Line.create({
      order: order._id,
      index: 0,
      status: "Delivered",
      supplierOrderNumber: "test-private-number",
      purchasePaise: 169900,
      shippingPaise: 4000,
      purchasedAt: new Date(),
    });
    const app = express();
    app.use(express.json());
    app.use("/messages", require("../../routes/notificationRoutes"));
    app.use(router);
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    async function api(path, body = null, user = admin, expected = 200) {
      const response = await fetch(
        "http://127.0.0.1:" + server.address().port + path,
        {
          method: body ? "POST" : "GET",
          headers: {
            "Content-Type": "application/json",
            ...(user
              ? {
                  Authorization:
                    "Bearer " +
                    jwt.sign({ userId: String(user) }, process.env.JWT_SECRET),
                }
              : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
      );
      const data = await response.json();
      assert.equal(response.status, expected, data.message);
      assert.doesNotMatch(
        JSON.stringify(data),
        /test-private|private-name|1699000/,
      );
      return data;
    }
    await api("/", null, null, 401);
    await api("/ledger", null, customer, 403);
    for (const endpoint of ["/founder", "/performance"]) {
      await api(endpoint, null, null, 401);
      await api(endpoint, null, customer, 403);
      await api(endpoint);
    }
    await api("/?period=weekend", null, admin, 400);
    await api("/founder/settings", { emailEnabled: false, urgentOnly: true }, customer, 403);
    await api("/founder/read", { all: true }, customer, 403);
    const first = await Promise.all([tick(), tick()]);
    assert.equal(first.filter(Boolean).length, 1);
    const dash = await api("/?period=month");
    assert.equal(dash.roles.length, 18);
    assert.equal(dash.dispatch.stale, true);
    assert.equal(dash.dispatch.asOf, null);
    assert.equal(ids.length, 20);
    assert.deepEqual(dash.dispatch.heads.map(h => h.id), ids);
    for (const head of dash.dispatch.heads) {
      const signal = head.id === "activation"
        ? { status: "No recent signal", lastWork: dash.dispatch.asOf }
        : dash.roles.find(role => role.id === (head.id === "checkout" ? "quality" : head.id));
      assert.ok(signal, "Expected a health source for " + head.id);
      assert.equal(head.status, signal.status, "Do not invent an active " + head.id + " worker");
      assert.equal(head.lastWork, signal.lastWork);
      assert.equal(head.lead, team(head.id).lead);
      assert.notEqual(head.backup, head.lead);
      assert.ok(head.specialists.length);
    }
    assert.equal(dash.counts.orders, 1);
    assert.equal(dash.finance.realizedContribution, null);
    assert.equal((await api("/daily")).reports.length, 1);
    await api("/recovery", null, customer, 403);
    assert.equal((await api("/recovery")).snapshot, null);
    await api("/supervisor", null, customer, 403);
    assert.equal((await api("/supervisor")).stale, true);
    const old = new Date(Date.now() - 10 * 60000);
    const base = { active: true, mode: "sync", status: "queued", attempts: 0, updatedAt: old,
      leaseUntil: null, due: null, cursor: "test-private" };
    const fixtures = [
      [{}, {}],
      [{}, { status: "running", due: old }],
      [{ paused: true }, {}],
      [{ repairEnabled: false }, {}],
      [{ lastError: "private-name" }, {}],
      [{}, { attempts: 3 }],
      [{}, { mode: "publish" }],
      [{}, { due: new Date(Date.now() + 60000) }],
      [{}, { status: "running", leaseUntil: new Date(Date.now() + 60000), due: old }],
      [{}, { status: "queued", active: false }],
    ];
    for (const [source, job] of fixtures) {
      const connection = id();
      await Connection.collection.insertOne({
        _id: connection, origin: "https://example.test", supplier: id(), interval: 5,
        repairEnabled: true, lastSuccess: old, failures: 0, ...source,
      });
      await Job.collection.insertOne({ ...base, connection, ...job });
    }
    const connection = id();
    await Connection.collection.insertOne({
      _id: connection, brand: "Motion Supply", origin: "https://example.test",
      supplier: id(), credential: "test-private", lastStockSync: old, lastPriceSync: old,
    });
    const sample = id();
    for (const [states, fresh, why, extra] of [
      [["available", "sold"], true, "A verified MRP is missing.", {}],
      [["sold"], true, "Connect an authoritative inventory feed.", {}],
      [["available"], false, "test-private", {}],
      [["available"], true, "test-private", { partnerArchived: true }],
      [["available"], true, "test-private", { isActive: true }],
    ]) {
      const product = id(), listing = id();
      await Product.collection.insertOne({
        _id: product, partnerListing: listing, productCode: String(product), slug: String(product), sku: String(product),
        catalogueOnly: true, isActive: false, ...extra,
        previewStatus: {
          expires: fresh ? Date.now() + 600000 : +old, pending: "stock",
          options: states.map((state) => ({ state })),
        },
      });
      await Listing.collection.insertOne({
        _id: listing, connection, externalId: String(listing), product, problem: why,
        publicationState: "blocked", lastVerified: old,
      });
    }
    for (const type of ["purchase-recovered", "purchase-paused", "purchase-recovered"])
      await Audit.create({ connection, listing: sample, type, message: "test-private" });
    const now = new Date();
    await models.Traffic.create({ at: old, requests: 30, elapsedMs: 30000, slow: 7, serverErrors: 0 });
    const runs = await Promise.all([supervisor.tick(), supervisor.tick()]);
    assert.equal(runs.filter(Boolean).length, 1);
    const health = await api("/supervisor");
    assert.equal(health.stale, false);
    const { dispatch } = await api("/?period=month");
    assert.equal(dispatch.stale, false);
    assert.equal(dispatch.open, dispatch.cases.length);
    assert.equal(dispatch.heads.reduce((sum, head) => sum + head.open, 0), dispatch.open);
    const mrp = dispatch.cases.find(row => row.id === "mrp:" + connection);
    assert.equal(mrp.brand, "Motion Supply");
    assert.equal(mrp.owner, team("activation").lead);
    assert.equal(mrp.impact, 1);
    assert.equal(mrp.checks, 0, "A completed price sync cannot stand in for an official page check");
    assert.equal(mrp.state, "assigned");
    assert.doesNotMatch(JSON.stringify(dispatch), /"(?:listings|pending|signature|credential|token)":/);
    assert.equal(health.quality.checked, 3);
    assert.equal(health.quality.held, 3);
    assert.equal(health.quality.eligible, 0);
    assert.equal(health.quality.defects, 0);
    assert.ok(!("cursor" in health.quality));
    assert.equal(health.recent.length, 1);
    assert.equal(health.recent[0].requeued, 2);
    assert.ok(health.recent[0].issues.some((item) => item.code === "api"));
    assert.equal(health.responses.meanResponseMs, 1000);
    const { snapshot: recovery, stale } = await api("/recovery");
    assert.equal(stale, false);
    assert.equal(recovery.brandCount, 1);
    assert.equal(recovery.brands[0].name, "Motion Supply");
    assert.equal(recovery.brands[0].connection, String(connection));
    assert.equal(recovery.totals.restricted, 3);
    for (const key of ["withStock", "soldOut", "unknown", "missingMRP", "recovered24h", "paused24h"])
      assert.equal(recovery.totals[key], 1, key);
    assert.equal(await Job.countDocuments({ status: "queued", due: { $gte: now }, cursor: "test-private" }), 3);
    assert.equal(await Audit.countDocuments({ type: "schedule-restored" }), 2);
    const close = await supervisor.summary({ $gte: old, $lt: new Date(Date.now() + 1000) });
    assert.equal(close.schedulesRestored, 2);
    assert.equal(close.flaggedChecks, 1);
    assert.equal(close.recovery.withStock, 1);
    assert.equal(close.purchaseRecovered, 1);
    assert.equal(close.caseOpened, dispatch.open);
    assert.equal(close.caseVerified, 0);
    await models.Lease.updateOne({ _id: "supervisor" }, { $set: { until: new Date(0) } });
    await models.Traffic.deleteMany({});
    assert.ok(await supervisor.tick());
    const latest = (await api("/supervisor?limit=1")).recent[0];
    assert.equal(latest.requeued, 0);
    assert.ok(latest.cleared.includes("Store performance"));

    const read = async () => (await api("/ledger?period=month")).entries[0];
    const current = await read();
    assert.equal(current.canConfirmExpenses, true);
    const body = {
      reference: "receipt-abc",
      gatewayPaise: 3000,
      taxPaise: 600,
      returnShippingPaise: 0,
      otherPaise: 0,
      reimbursementPaise: 0,
      evidenceVersion: current.evidenceVersion,
    };
    const path = "/ledger/" + current.orderId;
    await api(path + "/expenses", body, customer, 403);
    await api(path + "/expenses", { ...body, gatewayPaise: -100 }, admin, 400);
    await api(
      path + "/expenses",
      { ...body, reimbursementPaise: 1 },
      admin,
      400,
    );
    await api(path + "/expenses", body);
    await api(path + "/expenses", body, admin, 409);
    const saved = await read();
    assert.equal(saved.realizedContribution, 2400);
    await api(
      path + "/expenses",
      { ...body, evidenceVersion: saved.evidenceVersion },
      admin,
      409,
    );
    for (let i = 0; i < 2; i++) {
      await models.Lease.updateOne(
        { _id: "finance" },
        { $set: { until: new Date(0) } },
      );
      assert.ok(await tick());
    }
    const historical = await api(path + "/history");
    assert.equal(historical.revisions.length, 2);
    assert.equal(historical.revisions[0].entry.realizedContribution, 2400);
    await Line.updateOne(
      { order: order._id },
      { $set: { purchasePaise: 179900 } },
    );
    assert.equal((await read()).realizedContribution, null);
    assert.equal(
      (await Order.collection.findOne({ _id: order._id })).payment.amountPaid,
      1799,
    );
    const founder = require("../../utils/operations/founder");
    const founderRuns = await Promise.all([founder.tick(), founder.tick()]);
    assert.equal(founderRuns.filter(Boolean).length, 1);
    const inbox = await api("/founder");
    assert.ok(inbox.unread > 0 && inbox.settings.emailEnabled === false);
    assert.ok(inbox.messages.every(note => note.delivery === "inbox"));
    assert.doesNotMatch(JSON.stringify(inbox), /undefined|NaN|@example|test-private/i);
    await api("/founder/read", { all: true });
    assert.equal((await api("/founder")).unread, 0);
    await require("./communication-check.cjs")(server, customer, admin, order);
    console.log(
      "PASS operations access, demo isolation, eighteen health signals, nineteen department leads, private case membership, checkout inspection, supervisor recovery fences, API metrics, overlapping leases, receipt evidence, revision replay, stale costs and privacy.",
    );
  } finally {
    if (server) server.close();
    if (mongoose.connection.name === name)
      await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
