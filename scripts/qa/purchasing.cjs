"use strict";
// Isolated replica set and a fake supplier adapter. No live URLs, money or customers.
const m = require("mongoose");
const assert = require("node:assert/strict");
const express = require("express");
const { randomUUID, createHmac } = require("node:crypto");
const jwt = require("jsonwebtoken");
const { Line } = require("../../models/ManualFulfilment");
const Order = require("../../models/Order");
const Supplier = require("../../models/Supplier");
const PaymentAttempt = require("../../models/PaymentAttempt");
const { Connection, Listing } = require("../../models/PartnerImport");
const DeliveryEvent = require("../../models/DeliveryEvent");
const { pollTracking } = require("../../utils/purchasing/tracking");
const {
  Policy,
  Attempt,
  Control,
  Budget,
  Audit,
} = require("../../models/Purchasing");
const policy = require("../../utils/purchasing/policy");
const vendors = require("../../utils/purchasing/adapter");
const worker = require("../../utils/purchasing");
const User = require("../../models/User");
const id = () => new m.Types.ObjectId();
const token = id();
const op = randomUUID();
const config = {
  enabled: true,
  approved: true,
  perOrderPaise: 100000,
  dailyPaise: 300000,
  minContributionPaise: 500,
  maxShippingPaise: 3000,
  expensesPaise: 1000,
};
const receipts = new Map(),
  trackers = new Map(),
  submissions = [],
  quotes = [];
let live = false,
  mode = "success",
  beforeQuote = async () => {},
  beforeSend = async () => {},
  account = "A";
vendors.liveEnabled = () => live;
vendors.adapter = (connection) => ({
  key: account,
  tracking: trackers.get(String(connection._id)),
  test: async () => true,
  quote: async (payload) => {
    quotes.push(payload);
    assert.equal(payload.address, undefined);
    await beforeQuote();
    return {
      ...payload,
      available: true,
      deliverable: true,
      expiresAt: Date.now() + 120000,
      quoteId: "supplier123",
      purchasePaise: 79900,
      shippingPaise: 2000,
      totalPaise: 81900,
    };
  },
  submit: async (payload, guard) => {
    await beforeSend();
    assert(await guard());
    assert(!payload.address.email);
    submissions.push(payload);
    const receipt = {
      supplierOrderNumber: "TEST-" + randomUUID(),
      status: "accepted",
      paymentStatus: "paid",
      reference: payload.reference,
      items: payload.items,
      totalPaise: payload.totalPaise,
      currency: "INR",
    };
    receipts.set(payload.reference, receipt);
    if (mode === "timeout") throw Error("Controlled timeout");
    return receipt;
  },
  lookup: async (reference) => receipts.get(reference),
});
async function fixture(name) {
  const supplier = id(),
    connection = id(),
    listing = id(),
    product = id();
  await Supplier.collection.insertOne({
    _id: supplier,
    name,
    status: "active",
    verification: { status: "verified" },
    fulfillment: { dispatchToCustomer: true },
  });
  await Connection.create({
    _id: connection,
    supplier,
    brand: name,
    origin: "https://fixture.example.org",
    pricingBasis: "retail",
    currency: "INR",
    dispatchConfirmed: true,
  });
  await Listing.create({
    _id: listing,
    product,
    connection,
    externalId: "trousers",
    canonical: "https://fixture.example.org/trousers",
    publicationState: "published",
    mrpMissing: false,
    source: {
      variants: [
        {
          id: "M1",
          sourcePrice: 799,
          size: "M",
          color: "Blue",
          stock: 9,
          sku: "SKU001",
        },
      ],
    },
    lastVerified: new Date(),
  });
  return { supplier, connection, listing, product, name };
}
async function order(brands) {
  const orderId = id(),
    orderNumber = randomUUID();
  const total = brands.length * 899,
    orderProvider = "order_" + orderId;
  const row = {
    _id: orderId,
    user: id(),
    __v: 0,
    orderNumber,
    createdAt: new Date(),
    status: "confirmed",
    deliveryMethod: "standard",
    delivery: { method: "standard" },
    metadata: { demo: false, inventoryReserved: true },
    cancellation: { status: "not-cancelled" },
    returnRequest: { status: "not-requested" },
    refund: { status: "not-requested", submissionState: "not-started" },
    shippingAddress: {
      fullName: "Test Recipient",
      email: "example@example.test",
      phone: "9876543210",
      addressLine: "Sample",
      city: "Sample",
      state: "Sample",
      pincode: "123456",
    },
    pricing: { currency: "INR", finalTotal: total, shipping: 0 },
    payment: {
      method: "razorpay",
      gateway: "razorpay",
      status: "paid",
      amountDue: 0,
      amountPaid: total,
      totalAmount: total,
      amountsReconciled: true,
      refundedAmount: 0,
      grossCollected: total,
      razorpayPaymentId: "pay_" + orderId,
      transactionId: "pay_" + orderId,
      razorpayOrderId: orderProvider,
      verifiedAt: new Date(),
    },
    items: brands.map(({ supplier, connection, listing, product, name }) => ({
      brand: name,
      product,
      quantity: 1,
      selectedSize: "M",
      selectedColor: "Blue",
      sku: "SKU001",
      price: 899,
      sourcing: {
        supplier,
        connection,
        partnerListing: listing,
        manualRetail: true,
        meeshoProductLink: "https://fixture.example.org/trousers",
        variantId: "M1",
        sourceUnitPaise: 79900,
      },
    })),
  };
  await Order.collection.insertOne(row);
  await PaymentAttempt.collection.insertOne({
    _id: orderId,
    receipt: orderNumber,
    state: "ready",
    keyId: "rzp_live_CONTROLLED",
    razorpayOrderId: orderProvider,
    currency: "INR",
    amount: total * 100,
  });
  const lines = await Line.create(
    brands.map((_, index) => ({
      order: orderId,
      index,
      status: "Awaiting purchase",
      open: true,
      pending: true,
    })),
  );
  return {
    id: orderId,
    ref: orderNumber,
    lines: lines.map((l) => l._id),
    line: lines[0]._id,
  };
}
async function approve(b, settings = config) {
  await policy.test(String(b.connection), token);
  await policy.configure(String(b.connection), settings, token);
  await new Promise((r) => setTimeout(r, 5));
}
const states = async (o) =>
  Promise.all(
    o.lines.map(async (l) => (await Attempt.findById(l).lean())?.status),
  );
async function checkRisk() {
  const { checkHistory } = require("../../utils/purchasing/history");
  const brand = await fixture("Review checks");
  await approve(brand, { ...config, dailyPaise: 1000000 });
  const start = submissions.length;
  const quoteStart = quotes.length;
  const pending = async () => {
    const entry = await order([brand]);
    return Order.collection.findOne({ _id: entry.id });
  };
  const previous = (current, other = {}) =>
    Order.collection.insertOne({
      _id: id(),
      user: current.user,
      checkoutToken: randomUUID(),
      orderNumber: randomUUID(),
      createdAt: new Date(current.createdAt - 60_000),
      status: "confirmed",
      metadata: { demo: false },
      pricing: current.pricing,
      payment: { method: "razorpay", status: "paid" },
      items: current.items,
      ...other,
    });
  const duplicate = await pending();
  await previous(duplicate);
  const doublePayment = await pending();
  await previous(doublePayment, {
    user: id(),
    payment: {
      razorpayOrderId: "order_different",
      razorpayPaymentId: doublePayment.payment.razorpayPaymentId,
    },
  });
  const cancelled = await pending();
  const byCustomer = {
    status: "cancelled",
    cancellation: { status: "cancelled" },
    tracking: {
      events: [
        { status: "cancelled", description: "Order cancelled by customer." },
      ],
    },
  };
  for (let i = 0; i < 3; i++) await previous(cancelled, byCustomer);
  const delivery = await pending();
  const failed = {
    status: "shipped",
    payment: { method: "cod" },
    tracking: { exception: { type: "delivery-attempt-failed" } },
  };
  await previous(delivery, failed);
  await previous(delivery, {
    status: "out-for-delivery",
    payment: { method: "cod-partial" },
    directShipments: [{ status: "delivery-failed" }],
  });
  const express = await pending();
  await Order.collection.updateOne(
    { _id: express._id },
    { $set: { deliveryMethod: "express" } },
  );
  await worker.tick();
  for (const [current, reason] of [
    [duplicate, /same basket/],
    [doublePayment, /duplicate provider/],
    [cancelled, /customer cancellations/],
    [delivery, /COD delivery/],
    [express, /delivery service/],
  ]) {
    const a = await Attempt.findOne({ order: current._id });
    assert.equal(a.status, "review");
    assert.match(a.reason, reason);
  }
  assert.equal(submissions.length, start);
  assert.equal(quotes.length, quoteStart);

  const normal = await pending();
  await previous(normal, { items: [{ ...normal.items[0], quantity: 2 }] });
  await previous(normal, {
    createdAt: new Date(normal.createdAt - 11 * 60_000),
  });
  await previous(normal, {
    items: [{ ...normal.items[0], selectedColor: "Red" }],
  });
  await previous(normal, { user: id() });
  await previous(normal, { metadata: { demo: true } });
  await previous(normal, byCustomer);
  await previous(normal, byCustomer);
  await previous(normal, { ...byCustomer, createdAt: new Date(0) });
  await previous(normal, { ...byCustomer, tracking: { events: [] } });
  await previous(normal, failed);
  await previous(normal, { ...failed, status: "delivered" });
  await worker.tick();
  assert.equal(
    (await Attempt.findOne({ order: normal._id })).status,
    "purchased",
  );
  assert.equal(submissions.length, start + 1);
  const guest = { ...normal, user: null, guestSession: id() };
  await previous(guest, { guestSession: id() });
  await checkHistory(guest);
  await previous(guest, { guestSession: guest.guestSession });
  await assert.rejects(checkHistory(guest), /same basket/);
  await checkHistory({ ...guest, guestSession: null });
  console.log(
    "PASS payment replay, same basket, delivery terms, cancellation and COD reviews, quantity and session isolation",
  );
}

async function run() {
  await m.connect(
    "mongodb://127.0.0.1:" +
      Number(process.env.PARTNER_TEST_PORT || 27157) +
      "/purchasing_qa_" +
      op.replaceAll("-", "") +
      "?directConnection=true",
    { serverSelectionTimeoutMS: 5000 },
  );
  let server;
  try {
    await Promise.all(
      [
        Line,
        Order,
        Supplier,
        PaymentAttempt,
        DeliveryEvent,
        Connection,
        Listing,
        Attempt,
        Budget,
        Control,
        Policy,
        Audit,
        User,
      ].map((r) => r.init()),
    );
    process.env.JWT_SECRET = randomUUID() + randomUUID();
    await User.collection.insertOne({
      _id: token, name: "Operator A", email: "a@example.test",
      role: "admin",
      isActive: true,
    });
    const claim = jwt.sign({ userId: String(token) }, process.env.JWT_SECRET, {
      expiresIn: "10m",
    });
    const app = express();
    app.use(express.json());
    app.use("/orders", require("../../routes/purchasing"));
    app.use("/customer-orders", require("../../routes/orderRoutes"));
    app.use("/manual", require("../../routes/manualFulfilment"));
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const call = (path, method = "GET", body, admin = true) =>
      fetch("http://127.0.0.1:" + server.address().port + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(admin ? { Authorization: "Bearer " + (admin === true ? claim : admin) } : {}),
        },
        body: body && JSON.stringify(body),
      });
    const manualView = async (line, actor = true) => {
      const result = await call("/manual/" + line, "GET", null, actor);
      assert.equal(result.status, 200);
      return (await result.json()).item;
    };
    const adminSource = async (entry, actor = true) => {
      const res = await call("/customer-orders/admin/orders/" + entry.id, "GET", null, actor);
      const data = await res.json();
      assert.equal(res.status, 200, data.message);
      return data.order.items[0].sourcing;
    };
    const take = (line, version, actor = true) =>
      call("/manual/" + line + "/claim", "POST", { version }, actor);
    const a = await fixture("Brand A"),
      b = await fixture("Brand B");
    assert.equal((await call("/orders", "GET", null, false)).status, 401);
    assert.equal(
      (await call("/orders/" + a.connection, "PUT", config)).status,
      409,
    );
    assert.equal(
      (await call("/orders/" + a.connection + "/test", "POST", {})).status,
      200,
    );
    const prior = await order([a]);
    await worker.tick();
    assert.deepEqual(await states(prior), [undefined]);
    live = true;
    await Policy.updateOne(
      { _id: a.connection },
      { $set: { testedAt: new Date(1) } },
    );
    await assert.rejects(approveStale(), /Test the ordering/);
    async function approveStale() {
      return policy.configure(String(a.connection), config, token);
    }
    await approve(a);
    await approve(b);
    await worker.tick();
    assert.deepEqual(await states(prior), [undefined]);
    console.log(
      "PASS admin authentication, disabled default, stale integration test and no retroactive purchases",
    );
    const trackingKey = randomUUID();
    process.env.GYMDROBE_DELIVERY_KEYS = JSON.stringify({ [a.connection]: trackingKey });
    const trackingCalls = [];
    trackers.set(String(a.connection), async (reference) => {
      trackingCalls.push(reference);
      const connection = String(a.connection);
      const sentAt = Date.now();
      const payload = JSON.stringify({
        id: "delivered-1", reference,
        supplierOrderNumber: receipts.get(reference).supplierOrderNumber,
        status: "delivered", trackingNumber: "TEST-TRACKING-1",
        carrier: "Controlled Courier", occurredAt: new Date(sentAt).toISOString(),
      });
      const signature = createHmac("sha256", trackingKey)
        .update(connection + "." + sentAt + "." + payload).digest("hex");
      return { connection, sentAt, payload, signature };
    });
    const first = await order([a, b]);
    const pending = await (await call("/manual?orderId=" + first.ref)).json();
    assert.equal(pending.items.length, 2);
    assert.equal(pending.items[0].sourceUrl, null);
    assert.deepEqual(pending.items[0].allowedStatuses, []);
    assert.equal(
      (
        await call("/manual/" + first.line, "PATCH", {
          version: 0,
          status: "Purchased",
          supplierOrderNumber: "BAD",
          purchaseAmount: 10,
        })
      ).status,
      409,
    );
    await Promise.all([worker.tick(), worker.tick()]);
    assert.deepEqual(await states(first), ["purchased", "purchased"]);
    assert.equal(submissions.length, 2);
    assert.equal((await Line.findById(first.line)).purchasePaise, 79900);
    assert.equal((await Line.findById(first.line)).expensesPaise, undefined);
    assert.equal(
      (await policy.dashboard()).brands.find(
        (x) => x.id === String(a.connection),
      ).spentTodayPaise,
      81900,
    );
    assert(!JSON.stringify(await Attempt.find({})).includes("Test Recipient"));
    console.log(
      "PASS concurrent workers, multi-brand payment, one submission per line, blocked manual collision, no receipt PII",
    );
    assert.equal((await policy.dashboard()).tracking.monitored, 1);
    assert.equal((await Attempt.findById(first.lines[1])).trackingDue, undefined);
    await Attempt.updateOne({ _id: first.line }, { $set: { trackingDue: new Date(0) } });
    await Promise.all([pollTracking(), pollTracking()]);
    assert.deepEqual(trackingCalls, [(await Attempt.findById(first.line)).reference]);
    assert.equal((await policy.dashboard()).tracking.monitored, 0);
    assert.equal((await Line.findById(first.line)).status, "Delivered");
    assert.equal((await Line.findById(first.lines[1])).status, "Purchased");
    assert.equal((await Order.findById(first.id)).status, "processing");
    trackers.clear();
    console.log("PASS scheduled signed tracking updates one shipment once without completing another brand");
    const fixtureTest = await order([a]);
    await PaymentAttempt.updateOne(
      { _id: fixtureTest.id },
      { $set: { keyId: "rzp_test_QA" } },
    );
    const withoutPayment = await order([b]);
    await Order.updateOne(
      { _id: withoutPayment.id },
      {
        $set: {
          "payment.status": "partially-paid",
          "payment.method": "cod-partial",
          "payment.amountPaid": 90,
          "payment.amountDue": 809,
        },
      },
    );
    await worker.tick();
    assert.deepEqual(await states(fixtureTest), ["review"]);
    assert.deepEqual(await states(withoutPayment), ["review"]);
    assert.equal(quotes.length, 2);
    console.log("PASS test gateway and partial COD never request a quote");
    const interrupted = await order([a]);
    mode = "timeout";
    await worker.tick();
    mode = "success";
    assert.deepEqual(await states(interrupted), ["uncertain"]);
    const blocked = await manualView(interrupted.line);
    assert.equal(blocked.purchaseState, "Purchase reconciliation");
    assert.equal(blocked.canClaim, false);
    assert.equal(blocked.sourceUrl, null);
    const adminBlocked = await adminSource(interrupted);
    assert.equal(adminBlocked.meeshoProductLink, "");
    assert.deepEqual(adminBlocked.purchase, blocked);
    assert.equal((await take(interrupted.line, blocked.version)).status, 409);
    const afterTimeout = await order([a]);
    const priorQuotes = quotes.length;
    await worker.tick();
    assert.deepEqual(await states(afterTimeout), ["review"]);
    assert.equal(quotes.length, priorQuotes);
    assert.equal((await policy.dashboard()).brands.find(
      (brand) => brand.id === String(a.connection),
    ).awaitingReceipt, true);
    assert.equal(
      (await Line.findById(interrupted.line)).status,
      "Purchase reconciliation",
    );
    await Attempt.updateOne(
      { _id: interrupted.line },
      { $set: { due: new Date(0) } },
    );
    await policy.pause(true, token);
    await worker.tick();
    assert.deepEqual(await states(interrupted), ["purchased"]);
    assert.equal((await policy.dashboard()).brands.find(
      (brand) => brand.id === String(a.connection),
    ).awaitingReceipt, false);
    assert.equal(submissions.length, 3);
    const paused = await order([a]);
    await worker.tick();
    await policy.pause(false, token);
    await worker.tick();
    assert.deepEqual(await states(paused), [undefined]);
    console.log(
      "PASS timeout and restart reconciled by lookup only, no paused-order backlog",
    );
    const limit = await order([a, a]);
    await worker.tick();
    assert.deepEqual(await states(limit), ["purchased", "review"]);
    assert.equal(submissions.length, 4);
    assert.equal(
      (await policy.dashboard()).brands.find(
        (x) => x.id === String(a.connection),
      ).spentTodayPaise,
      245700,
    );
    const over = await order([a]);
    await worker.tick();
    assert.deepEqual(await states(over), ["review"]);
    assert.equal(submissions.length, 4);
    console.log("PASS atomic per-brand daily and same-order limits");
    const refund = await order([b]);
    await Order.updateOne(
      { _id: refund.id },
      { $set: { "refund.status": "pending" } },
    );
    await worker.tick();
    assert.deepEqual(await states(refund), ["review"]);
    const cancel = await order([b]);
    beforeQuote = async () =>
      Order.updateOne({ _id: cancel.id }, { $set: { status: "cancelled" } });
    await worker.tick();
    beforeQuote = async () => {};
    assert.deepEqual(await states(cancel), ["review"]);
    const revoked = await order([b]);
    beforeQuote = async () =>
      policy.configure(String(b.connection), { enabled: false }, token);
    await worker.tick();
    beforeQuote = async () => {};
    assert.deepEqual(await states(revoked), ["review"]);
    assert.equal(submissions.length, 4);
    const fallback = await order([b]);
    const takeover = await call("/manual/" + fallback.line + "/claim", "POST", { version: 0 });
    assert.equal(takeover.status, 200, await takeover.text());
    const manual = await call("/manual/" + fallback.line, "PATCH", {
      version: 1,
      status: "Purchased",
      purchaseAmount: 799,
      supplierOrderNumber: "TEST-MANUAL",
    });
    assert.equal(manual.status, 200, await manual.text());
    console.log(
      "PASS refund, mid-quote cancellation and revoked authorization. Manual fallback remains available.",
    );
    await approve(b);
    const suspended = await order([b]);
    await User.updateOne({ _id: token }, { $set: { isActive: false } });
    await worker.tick();
    assert.deepEqual(await states(suspended), ["review"]);
    await User.updateOne({ _id: token }, { $set: { isActive: true } });
    const switched = await order([b]);
    account = "B";
    await worker.tick();
    assert.deepEqual(await states(switched), ["review"]);
    account = "A";
    const mid = await order([b]);
    beforeSend = async () => policy.pause(true, token);
    await worker.tick();
    assert.deepEqual(await states(mid), ["uncertain"]);
    const lockedVersion = (await Line.findById(mid.line)).version;
    await Attempt.updateOne({ _id: mid.line }, { $set: { due: new Date(0) } });
    await worker.tick();
    assert.deepEqual(await states(mid), ["uncertain"]);
    assert.equal((await Line.findById(mid.line)).version, lockedVersion);
    assert.equal(submissions.length, 4);
    console.log(
      "PASS removed administrator, account change, last-moment emergency stop and no retry on unknown receipt",
    );
    beforeSend = async () => {};
    await policy.pause(false, token);
    await checkRisk();
    const concurrent = await fixture("Concurrent brand");
    await approve(concurrent);
    const one = await order([concurrent]), two = await order([concurrent]);
    let duringQuote;
    beforeQuote = async () => {
      beforeQuote = async () => {};
      await worker.tick();
      duringQuote = await states(two);
    };
    await worker.tick();
    assert.deepEqual(duringQuote, [undefined]);
    assert.deepEqual(await states(one), ["purchased"]);
    assert.deepEqual(await states(two), ["purchased"]);
    console.log("PASS normal overlapping same-brand orders wait for the active purchase and both complete");
    live = false;
    const disabled = await order([a]);
    const quoteCount = quotes.length;
    await worker.tick();
    assert.deepEqual(await states(disabled), ["review"]);
    assert.equal((await Line.findById(disabled.line)).status, "Awaiting purchase");
    live = true;
    await worker.tick();
    assert.equal(quotes.length, quoteCount);
    console.log("PASS disabled server hands off to manual review without later automatic spending");
    const other = id();
    await User.collection.insertOne({ _id: other, role: "admin", name: "Operator B",
      isActive: true, email: "b@example.test" });
    const second = jwt.sign({ userId: String(other) }, process.env.JWT_SECRET, { expiresIn: "10m" });
    const brand = await fixture("Takeover");
    await approve(brand);
    const pref = async (preference, waitMinutes = 0, generation) => {
      const current = await Policy.findById(brand.connection);
      return call("/orders/" + brand.connection + "/preference", "PUT",
        { preference, waitMinutes, generation: generation ?? current.generation });
    };
    assert.equal((await pref("wait", 0)).status, 409);
    assert.equal((await pref("wait", 5)).status, 200);
    assert.equal((await pref("automatic", 0, 0)).status, 409);
    const stopped = await order([brand, b]);
    live = false;
    const manualFallback = await manualView(stopped.line);
    assert.equal(manualFallback.purchaseState, "Manual purchase needed");
    assert(manualFallback.canClaim && !manualFallback.waitUntil && !manualFallback.sourceUrl);
    live = true;
    const oldAccount = account;
    account = "unapproved";
    assert.equal((await manualView(stopped.line)).purchaseState, "Manual purchase needed");
    account = oldAccount;
    const initial = await manualView(stopped.line);
    assert.equal(initial.purchaseState, "Waiting for takeover");
    assert.equal(initial.canClaim, true);
    assert(new Date(initial.waitUntil) > new Date());
    assert.equal((await take(stopped.line, 0, false)).status, 401);
    const responses = await Promise.all([
      take(stopped.line, 0), take(stopped.line, 0, second), worker.tick(),
    ]);
    const statuses = responses.slice(0, 2).map(res => res.status);
    assert.deepEqual([...statuses].sort(), [200, 409]);
    const owner = statuses[0] === 200 ? true : second;
    const otherAdmin = owner === true ? second : true;
    const mine = await manualView(stopped.line, owner);
    const theirs = await manualView(stopped.line, otherAdmin);
    assert.equal(mine.assignedToMe, true);
    assert.equal(mine.purchaseState, "Assigned to you");
    assert.equal(mine.version, 1);
    assert(mine.sourceUrl && mine.deliveryText && mine.canRelease);
    live = false;
    assert.equal((await manualView(stopped.line, owner)).canRelease, false);
    live = true;
    assert.equal(theirs.sourceUrl, null);
    assert.equal(theirs.deliveryText, "");
    assert.deepEqual(theirs.allowedStatuses, []);
    assert.equal((await adminSource(stopped, otherAdmin)).meeshoProductLink, "");
    const admin = await adminSource(stopped, owner);
    assert.deepEqual(admin.purchase, mine);
    assert.equal(admin.meeshoProductLink, mine.sourceUrl);
    assert.equal((await take(stopped.line, 0, owner)).status, 409);
    const manualReceipt = {
      version: mine.version, status: "Purchased", purchaseAmount: 799,
      supplierOrderNumber: "FIXTURE-MANUAL", shippingCost: 30, expenses: 10,
    };
    const save = actor => call("/manual/" + stopped.line, "PATCH", manualReceipt, actor);
    assert.equal((await save(otherAdmin)).status, 409);
    assert.equal((await save(owner)).status, 200);
    assert.equal((await save(owner)).status, 409);
    const done = await manualView(stopped.line, owner);
    assert(done.purchasedAt && !done.sourceUrl && !done.canRelease && !done.canClaim);
    assert.equal(done.actualContribution, 60);
    assert.equal((await take(stopped.line, done.version, owner)).status, 409);
    assert.equal((await adminSource(stopped, owner)).meeshoProductLink, "");
    console.log("PASS wait countdown, stale preference, competing admins, private delivery, both screens and receipt replay");

    // The purchase itself can exhaust supplier stock. A receipt records that
    // existing purchase without reopening links, exposing the recipient or
    // handing the line back to the automatic buyer.
    const receiptBrand = await fixture("Last unit");
    await approve(receiptBrand);
    const last = await order([receiptBrand]);
    const immediate = await order([receiptBrand]);
    assert.equal((await take(last.line, 0)).status, 200);
    assert.equal((await take(immediate.line, 0)).status, 200);
    const initialClaim = await manualView(last.line);
    assert(initialClaim.sourceUrl && initialClaim.canRelease);
    await Listing.updateOne({ _id: receiptBrand.listing }, { $set: { "source.variants.0.stock": 0 } });
    const late = await manualView(last.line);
    assert.equal(late.receiptOnly, true);
    assert(!late.sourceUrl && !late.deliveryText);
    assert.equal((await call("/manual/" + immediate.line, "PATCH", {
      ...manualReceipt, supplierOrderNumber: "RECEIPT-AVAILABLE", receiptConfirmed: true,
    })).status, 200);
    assert((await manualView(immediate.line)).purchasedAt);
    const pendingReceipt = { version: initialClaim.version, status: "Awaiting supplier receipt" };
    const editLast = (body, actor) => call("/manual/" + last.line, "PATCH", body, actor);
    assert.equal((await editLast(manualReceipt)).status, 409);
    assert.equal((await editLast(pendingReceipt)).status, 409);
    assert.equal((await editLast({ ...pendingReceipt, submitted: true }, second)).status, 409);
    assert.equal((await editLast({ ...pendingReceipt, submitted: true })).status, 200);
    const waitingReceipt = await manualView(last.line);
    assert.equal(waitingReceipt.status, pendingReceipt.status);
    assert(waitingReceipt.urgent && !waitingReceipt.canRelease && !waitingReceipt.sourceUrl);
    await Listing.updateOne({ _id: receiptBrand.listing }, { $set: { "source.variants.0.stock": 10 } });
    const beforeReceipt = submissions.length;
    await worker.tick();
    assert.equal(submissions.length, beforeReceipt);
    const restocked = await manualView(last.line);
    assert(restocked.receiptOnly && !restocked.canClaim && !restocked.canRelease);
    assert(!restocked.deliveryText && !restocked.sourceUrl);
    assert.deepEqual(restocked.allowedStatuses, ["Purchased"]);
    assert.equal((await call("/manual/" + last.line + "/release", "POST",
      { version: restocked.version, confirmed: true })).status, 409);
    assert.equal((await editLast({ version: restocked.version, status: "Awaiting purchase" })).status, 409);
    const reconcile = { ...manualReceipt, version: restocked.version,
      supplierOrderNumber: "LAST-UNIT", receiptConfirmed: true };
    assert.equal((await editLast({ ...reconcile, supplierOrderNumber: "" })).status, 400);
    assert.equal((await editLast({ ...reconcile, receiptConfirmed: false })).status, 409);
    assert.equal((await editLast(reconcile, second)).status, 409);
    await Listing.updateOne({ _id: receiptBrand.listing }, { $set: { "source.variants.0.id": "wrong" } });
    assert.equal((await editLast(reconcile)).status, 409);
    await Listing.updateOne({ _id: receiptBrand.listing }, { $set: { "source.variants.0.id": "M1" } });
    assert.equal((await editLast(reconcile)).status, 200);
    assert.equal((await editLast(reconcile)).status, 409);
    const recorded = await manualView(last.line);
    assert(recorded.purchasedAt && !recorded.sourceUrl && !recorded.canClaim && !recorded.canRelease);
    assert.equal(recorded.supplierOrderNumber, "LAST-UNIT");
    assert.equal((await Line.findById(last.line)).history.at(-1).status, "Supplier receipt reconciled");
    console.log("PASS last-unit receipt, unresolved submission fenced through restock and worker run, no duplicate purchase");

    const deferred = await order([brand]);
    await worker.tick();
    assert.deepEqual(await states(deferred), [undefined]);
    await Line.collection.updateOne({ _id: deferred.line },
      { $set: { createdAt: new Date(Date.now() - 301000) } });
    // Simulate the elapsed window while preserving the real order's authority.
    await Policy.updateOne({ _id: brand.connection }, { $set: { approvedAt: new Date(Date.now() - 302000) } });
    await Control.updateOne({ _id: "global" }, { $set: { resumedAt: new Date(Date.now() - 302000) } });
    const before = submissions.length;
    await worker.tick();
    assert.deepEqual(await states(deferred), ["purchased"]);
    assert.equal(submissions.length, before + 1);
    assert.equal((await pref("manual")).status, 200);
    const held = await order([brand]);
    await worker.tick();
    assert.deepEqual(await states(held), [undefined]);
    assert.equal((await pref("automatic")).status, 200);
    await new Promise(r => setTimeout(r, 5));
    await worker.tick();
    assert.deepEqual(await states(held), [undefined]);
    console.log("PASS opt-in delay before dispatch and manual preference with no retroactive spending");

    const transfer = await order([brand]);
    let during;
    beforeQuote = async () => {
      beforeQuote = async () => {};
      const checking = await manualView(transfer.line);
      assert.equal(checking.purchaseState, "Automatic check in progress");
      assert.equal((await take(transfer.line, checking.version)).status, 200);
      during = await manualView(transfer.line);
    };
    await worker.tick();
    assert.equal(during.purchaseState, "Waiting for automation to stop");
    assert(!during.sourceUrl && !during.canClaim && !during.assignedToMe);
    const handed = await manualView(transfer.line);
    assert(handed.assignedToMe && handed.canRelease && handed.sourceUrl);
    const intent = await Attempt.findById(transfer.line);
    await worker.tick();
    assert.equal(submissions.length, before + 1);
    const release = confirmed => call("/manual/" + transfer.line + "/release",
      "POST", { version: handed.version, confirmed });
    assert.equal((await release(false)).status, 409);
    assert.equal((await release(true)).status, 200);
    assert.equal((await release(true)).status, 409);
    assert.equal((await manualView(transfer.line)).sourceUrl, null);
    await Promise.all([worker.tick(), worker.tick()]);
    assert.equal(submissions.length, before + 2);
    assert.equal(submissions.at(-1).reference, intent.reference);
    assert.equal((await manualView(transfer.line)).canClaim, false);
    console.log("PASS takeover during quote waits for worker acknowledgement, releases explicitly, preserves reference");

    const closed = await order([brand]);
    assert.equal((await take(closed.line, 0)).status, 200);
    const placed = await manualView(closed.line);
    await Order.updateOne({ _id: closed.id }, { $set: { status: "cancelled" } });
    const cancelledView = await manualView(closed.line);
    assert(!cancelledView.sourceUrl && !cancelledView.canRelease);
    assert.equal((await call("/manual/" + closed.line, "PATCH",
      { ...manualReceipt, version: placed.version })).status, 409);
    const disputed = await order([brand]);
    const info = await Order.findById(disputed.id);
    await require("../../models/SupportTicket").collection.insertOne({
      user: info.user, orderId: disputed.ref, status: "open", priority: "review",
    });
    assert.equal((await take(disputed.line, 0)).status, 409);
    await worker.tick();
    assert.deepEqual(await states(disputed), ["review"]);
    assert.equal(submissions.length, before + 2);
    console.log("PASS cancellation after claim and unresolved customer issue block manual and automatic purchase");

    const racingBrand = await fixture("Competing operator and worker");
    await approve(racingBrand);
    const contested = await order([racingBrand]);
    const priorCount = submissions.length;
    const [claimResponse] = await Promise.all([take(contested.line, 0), worker.tick()]);
    assert([200, 409].includes(claimResponse.status));
    await worker.tick();
    const manualWon = claimResponse.status === 200;
    assert.deepEqual(await states(contested), [manualWon ? "manual" : "purchased"]);
    assert.equal(submissions.length, priorCount + (manualWon ? 0 : 1));
    assert.equal(!!(await manualView(contested.line)).sourceUrl, manualWon);
    const delayed = await order([racingBrand]);
    const countBeforeRestart = submissions.length;
    let afterRestart;
    beforeQuote = async () => {
      beforeQuote = async () => {};
      const active = await manualView(delayed.line);
      assert.equal((await take(delayed.line, active.version)).status, 200);
      await Attempt.updateOne({ _id: delayed.line }, { $set: { due: new Date(0) } });
      await worker.tick();
      afterRestart = await manualView(delayed.line);
    };
    await worker.tick();
    assert.equal(afterRestart.purchaseState, "Assigned to you");
    assert.deepEqual(await manualView(delayed.line), afterRestart);
    assert.equal(submissions.length, countBeforeRestart);
    console.log("PASS operator vs worker version race and delayed quote after stopped worker recovery");

    // These raw writes create isolated historical fixtures only. No production
    // order snapshot is ever rewritten by administration or the worker.
    const shop = await fixture("Shopify test");
    const woo = await fixture("WooCommerce test");
    const mixed = await order([shop, woo]);
    const expected = [
      "https://fixture.example.org/trousers?variant=604",
      "https://fixture.example.org/trousers?variation_id=M1",
    ];
    await Connection.updateOne({ _id: shop.connection }, { $set: { platform: "shopify" } });
    await Connection.updateOne({ _id: woo.connection }, { $set: { platform: "woocommerce" } });
    await Listing.updateOne({ _id: shop.listing }, { $set: { "source.variants.0.id": "604" } });
    await Listing.updateOne({ _id: woo.listing }, { $set: { "source.variants.0.variantUrl": expected[1] } });
    await Order.collection.updateOne({ _id: mixed.id }, { $set: { "items.0.sourcing.variantId": "604" },
      $unset: { "items.1.sourcing.meeshoProductLink": 1 } });
    const shopper = id();
    await User.collection.insertOne({ _id: shopper, name: "Buyer", email: "buyer@example.test", role: "customer" });
    const shopperToken = jwt.sign({ userId: String(shopper) }, process.env.JWT_SECRET, { expiresIn: "10m" });
    assert.equal((await take(mixed.line, 0, shopperToken)).status, 403);
    assert.equal((await call("/customer-orders/admin/orders/" + mixed.id, "GET", null, shopperToken)).status, 403);
    for (const line of mixed.lines) assert.equal((await take(line, 0)).status, 200);
    const detail = await (await call("/customer-orders/admin/orders/" + mixed.id)).json();
    for (const [i, line] of mixed.lines.entries()) {
      const view = await manualView(line);
      assert.equal(view.sourceUrl, expected[i]);
      assert.equal(view.linkSource, i ? "current-product" : "snapshot");
      assert.deepEqual(detail.order.items[i].sourcing.purchase, view);
    }
    assert.equal((await call("/manual/" + mixed.line, "PATCH",
      { version: 1, status: "Supplier stock issue" })).status, 200);
    const reported = await manualView(mixed.line);
    assert.equal(reported.version, 2);
    assert.equal(reported.sourceUrl, expected[0]);
    await Listing.updateOne({ _id: shop.listing }, { $set: { "source.variants.0.id": "605" } });
    await Listing.updateOne({ _id: woo.listing }, { $set: { canonical: "https://other.example.org/trousers" } });
    const changed = await (await call("/customer-orders/admin/orders/" + mixed.id)).json();
    for (const [i, line] of mixed.lines.entries()) {
      const view = await manualView(line);
      assert.equal(view.sourceUrl, null);
      assert(!view.allowedStatuses.includes("Purchased"));
      assert.equal(changed.order.items[i].sourcing.meeshoProductLink, "");
      assert.deepEqual(changed.order.items[i].sourcing.purchase, view);
    }
    console.log("PASS mixed Shopify and legacy WooCommerce, reporting, wrong domain, changed variant and customer denial");
  } finally {
    if (server) server.close();
    await m.connection.dropDatabase();
    await m.disconnect();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
