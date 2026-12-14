"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { verify, project } = require("../utils/deliveryEvents");
const { answer, priority } = require("../utils/orderAssistance");

const connection = "a".repeat(24),
  secret = "b".repeat(32),
  now = Date.now();
const item = { sourcing: { manualRetail: true, connection } };
const order = {
  _id: "123",
  status: "processing",
  orderNumber: "GD-1",
  items: [item, item],
  payment: { status: "paid", amountDue: 0 },
};
const receipt = {
  supplierOrderNumber: "receipt1",
  index: 0,
  purchasedAt: new Date(now - 3600000),
  order: order._id,
  status: "Purchased",
};
const event = {
  id: "event1",
  trackingNumber: "x",
  carrier: "Courier",
  orderNumber: order.orderNumber,
  supplierOrderNumber: "receipt1",
  status: "shipped",
  index: 0,
  occurredAt: new Date(now - 100).toISOString(),
};
const sign = (fields) => {
  const payload = JSON.stringify(fields);
  return {
    connection,
    sentAt: now,
    payload,
    signature: createHmac("sha256", secret)
      .update(connection + "." + now + "." + payload)
      .digest("hex"),
  };
};

test("shipment updates require a current signature bound to one connection and exact payload", () => {
  const envelope = sign(event),
    keys = { [connection]: secret };
  assert.equal(verify(envelope, keys, now).status, "shipped");
  for (const e of [
    { ...envelope, connection: "b".repeat(24) },
    { ...envelope, payload: envelope.payload + " " },
    { ...envelope, signature: "0".repeat(64) },
    sign({ ...event, status: "refunded" }),
    sign({ ...event, index: -1 }),
    sign({ ...event, expectedDelivery: "yesterday" }),
    sign({ ...event, trackingNumber: "<script>" }),
  ]) {
    assert.throws(() => verify(e, keys, now));
  }
  assert.throws(() => verify(envelope, keys, now + 300001));
  assert.throws(() => verify(envelope, {}));
});

test("one courier cannot complete unrelated, unpaid, cancelled or split orders", () => {
  const e = { ...event, status: "delivered", connection };
  for (const patch of [
    { connection: "wrong" },
    { index: 1 },
    { supplierOrderNumber: "wrong" },
  ])
    assert.throws(() => project(order, receipt, { ...e, ...patch }));
  for (const patch of [
    { status: "cancelled" },
    { payment: { status: "paid", amountDue: 1 } },
    { payment: { status: "failed" } },
  ])
    assert.throws(() => project({ ...order, ...patch }, receipt, e));
  const first = project(order, receipt, e);
  assert.equal(first.changes.status, undefined);
  assert.equal(first.lineChanges.status, "Delivered");
  const second = project(
    { ...order, ...first.changes },
    { ...receipt, index: 1 },
    { ...e, index: 1 },
  );
  assert.equal(second.changes.status, "delivered");
  assert.equal(second.changes.directShipments.length, 2);
  assert.ok(!JSON.stringify(second.changes).includes("receipt1"));
  assert.ok(!JSON.stringify(second.changes).includes(connection));
  assert.throws(() =>
    project({ ...order, ...first.changes }, receipt, {
      ...e,
      status: "shipped",
    }),
  );
});

test("return tracking requires an approved item and leaves refund and line untouched", () => {
  const e = { ...event, connection, status: "return-collected" };
  const approved = { status: "approved", items: [{ index: 0 }] };
  assert.throws(() => project(order, receipt, e));
  assert.throws(() =>
    project(
      { ...order, returnRequest: { ...approved, items: [{ index: 1 }] } },
      receipt,
      e,
    ),
  );
  const result = project(
    {
      ...order,
      status: "delivered",
      returnRequest: approved,
      refund: { status: "pending" },
    },
    receipt,
    e,
  );
  assert.deepEqual(Object.keys(result.changes), ["directShipments"]);
  assert.equal(result.lineChanges, undefined);
});

test("automatic support gives scoped guidance without promising an outcome", () => {
  const query = (message) => answer({ message, order });
  assert.match(query("Where is my parcel?").reply, /processing/);
  assert.match(query("How can I cancel this?").reply, /does not cancel/);
  assert.equal(
    answer({ message: "Cancel", order, purchasing: true }).priority,
    "review",
  );
  const delivered = {
    ...order,
    status: "delivered",
    delivery: { deliveredAt: new Date() },
    items: [{}, { returnsEligible: "no" }],
  };
  assert.match(
    answer({ order: delivered, message: "Return this" }).reply,
    /1 of 2/,
  );
  assert.match(
    answer({ product: { colors: ["Black"], sizes: ["XL"] }, message: "size" })
      .reply,
    /XL.*Black/,
  );
  assert.equal(query("Why was I charged twice?").priority, "review");
  for (const question of [
    "Damaged goods",
    "Missing parcel",
    "Legal complaint",
    "Chargeback",
    "medical advice",
    "supplements",
  ])
    assert.equal(priority(question), true);
});

test("confirmed dispatch, exceptions and terminal states preserve a consistent shipment", () => {
  const dispatch = project(order, receipt, { ...event, connection });
  assert.match(dispatch.lineChanges.dispatchDate, /^\d{4}-\d{2}-\d{2}$/);
  const delay = {
    ...event,
    connection,
    status: "attempt-failed",
    occurredAt: new Date(now).toISOString(),
  };
  const result = project(
    { ...order, ...dispatch.changes },
    { ...receipt, ...dispatch.lineChanges },
    delay,
  );
  assert.equal(result.lineChanges.urgent, true);
  assert.equal(result.lineChanges.open, true);
  assert.equal(result.changes.status, undefined);
  for (const line of [
    { status: "Cancellation requested" },
    { courier: "Another" },
    { trackingNumber: "another" },
  ])
    assert.throws(() => project(order, { ...receipt, ...line }, delay));
  const end = project(order, receipt, {
    ...event,
    connection,
    status: "returned-to-origin",
  });
  assert.throws(() => project({ ...order, ...end.changes }, receipt, delay));
});

test("routine support reports only available product facts and confirmed estimates", () => {
  const future = new Date(now + 2 * 86400000);
  const tracking = (eta) =>
    answer({
      message: "Track my parcel",
      order: {
        ...order,
        directShipments: [{ status: "shipped", expectedDelivery: eta }],
      },
    }).reply;
  assert.match(tracking(future), /Recorded delivery estimate/);
  assert.doesNotMatch(tracking(new Date(0)), /Recorded delivery estimate/);
  assert.doesNotMatch(tracking(null), /Recorded delivery estimate/);
  const message = "What sizes can I buy?";
  assert.match(
    answer({ message, product: { catalogueOnly: true, material: "Cotton" } })
      .reply,
    /unavailable.*Cotton/,
  );
  assert.match(
    answer({ message, product: { stockStatus: "out-of-stock" } }).reply,
    /out of stock/,
  );
  assert.equal(answer({ message: "My payment is missing" }).priority, "review");
  assert.equal(answer({ message: "Is whey safe?" }).priority, "review");
});
