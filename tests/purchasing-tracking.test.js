"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash, createHmac } = require("node:crypto");
const mongoose = require("mongoose");
const { Attempt } = require("../models/Purchasing");
const { Line } = require("../models/ManualFulfilment");
const { Connection } = require("../models/PartnerImport");
const DeliveryEvent = require("../models/DeliveryEvent");
const { interval, pollTracking } = require("../utils/purchasing/tracking");
const { ingest } = require("../utils/purchasing/shipments");
const vendors = require("../utils/purchasing/adapter");
const connection = "a".repeat(24);
const secret = "local-only-test-key".repeat(2);
const attempt = {
  _id: "b".repeat(24),
  line: "b".repeat(24),
  reference: "gd_123",
  connection,
  supplierOrderNumber: "supplier-123",
  adapterKey: "account-A",
  status: "purchased",
};
const line = {
  status: "Purchased",
  purchasedAt: new Date(Date.now() - 60000),
  supplierOrderNumber: attempt.supplierOrderNumber,
};
const envelope = (changes) => {
  const sentAt = Date.now();
  const payload = JSON.stringify({
    id: "delivery-1",
    reference: attempt.reference,
    supplierOrderNumber: attempt.supplierOrderNumber,
    occurredAt: new Date(sentAt - 1000).toISOString(),
    status: "shipped",
    carrier: "Test",
    trackingNumber: "T123",
    ...changes,
  });
  const signature = createHmac("sha256", secret)
    .update(connection + "." + sentAt + "." + payload)
    .digest("hex");
  return { connection, sentAt, payload, signature };
};

test.beforeEach(() => {
  process.env.GYMDROBE_DELIVERY_KEYS = JSON.stringify({ [connection]: secret });
});
test.afterEach(() => {
  delete process.env.GYMDROBE_DELIVERY_KEYS;
});

test("even valid signed tracking for a different receipt cannot update the requested shipment", async (t) => {
  const tx = t.mock.method(mongoose.connection, "transaction", async (work) => work({}));
  for (const changes of [
    { reference: "other" },
    { connection: "c".repeat(24) },
    { supplierOrderNumber: "other" },
  ])
    await assert.rejects(ingest(envelope(), { ...attempt, ...changes }), { courierStatus: 409 });
  await assert.rejects(ingest({ ...envelope(), signature: "0".repeat(64) }, attempt), {
    courierStatus: 401,
  });
  assert.equal(tx.mock.callCount(), 0);

  // A webhook and a scheduled check for the same event share replay protection.
  const body = envelope();
  const bodyDigest = createHash("sha256").update(body.payload).digest("hex");
  t.mock.method(DeliveryEvent, "findById", () => ({
    session: () => ({ lean: () => ({ bodyDigest }) }),
  }));
  assert.deepEqual(await ingest(body, attempt), { duplicate: true });
  assert.deepEqual(await ingest(body), { duplicate: true });
});

function setup(t, { saved = line, response, key = "account-A", failures = 0 } = {}) {
  const tracking = t.mock.fn(async () => response || { status: "pending" });
  t.mock.method(vendors, "adapter", () => ({ tracking, key }));
  const mockQuery = (value) => ({ select: () => ({ lean: () => value }) });
  t.mock.method(Line, "findById", () => mockQuery(saved));
  t.mock.method(Connection, "findById", () => mockQuery({ _id: connection }));
  let due = new Date(0);
  t.mock.method(Attempt, "findOneAndUpdate", (match, changes, options) => {
    assert.equal(match.status, "purchased");
    assert.equal(options.returnDocument, "after");
    if (+due > +match.trackingDue.$lte) return { lean: () => null };
    due = changes.$set.trackingDue;
    return { lean: () => ({ ...attempt, trackingDue: due, trackingFailures: failures }) };
  });
  const update = t.mock.method(Attempt, "updateOne", async () => ({}));
  return { tracking, update };
}

test("concurrent tracking workers reserve one interval without sending recipient data", async (t) => {
  const { tracking, update } = setup(t);
  const start = Date.now();
  await Promise.all([pollTracking(), pollTracking()]);
  assert.equal(tracking.mock.callCount(), 1);
  assert.deepEqual(tracking.mock.calls[0].arguments, [attempt.reference]);
  assert.equal(update.mock.callCount(), 1);
  const [query, changes, options] = update.mock.calls[0].arguments;
  assert.equal(query._id, attempt._id);
  assert.ok(+query.trackingDue >= start + interval);
  assert.equal(changes.$set.trackingFailures, 0);
  assert.ok(changes.$set.trackingCheckedAt instanceof Date);
  assert.equal(options.timestamps, false);
});

test("tracking stops on a manually completed line without calling the supplier", async (t) => {
  const { tracking, update } = setup(t, { saved: { ...line, status: "Delivered" } });
  await pollTracking();
  assert.equal(tracking.mock.callCount(), 0);
  assert.equal(update.mock.calls[0].arguments[1].$unset.trackingDue, 1);
});

for (const scenario of ["missing-key", "wrong-account", "invalid-signature"]) {
  test("tracking backs off safely on " + scenario, async (t) => {
    if (scenario === "missing-key") delete process.env.GYMDROBE_DELIVERY_KEYS;
    const { tracking, update } = setup(t, {
      failures: 2,
      key: scenario === "wrong-account" ? "other-account" : attempt.adapterKey,
      response: { ...envelope(), signature: "0".repeat(64) },
    });
    const start = Date.now();
    await pollTracking();
    assert.equal(tracking.mock.callCount(), scenario === "invalid-signature" ? 1 : 0);
    const changes = update.mock.calls[0].arguments[1];
    assert.deepEqual(Object.keys(changes.$set).sort(), ["trackingDue", "trackingFailures"]);
    assert.equal(changes.$set.trackingFailures, 3);
    assert.ok(+changes.$set.trackingDue >= start + interval * 4);
  });
}
