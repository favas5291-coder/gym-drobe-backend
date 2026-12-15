"use strict";
const { Attempt } = require("../../models/Purchasing");
const { Line } = require("../../models/ManualFulfilment");
const { Connection } = require("../../models/PartnerImport");
const { ingest, signingConfigured } = require("./shipments");
const vendors = require("./adapter");

const interval = 15 * 60000;
const terminal = new Set(["Delivered", "Refunded", "Cancelled", "Return requested"]);

async function refresh(attempt) {
  const target = { _id: attempt._id, status: "purchased", trackingDue: attempt.trackingDue };
  let changes;
  try {
    const line = await Line.findById(attempt.line)
      .select("status supplierOrderNumber purchasedAt")
      .lean();
    if (!line?.purchasedAt || line.supplierOrderNumber !== attempt.supplierOrderNumber)
      throw Error("Check the supplier receipt.");
    if (terminal.has(line.status)) {
      changes = { $unset: { trackingDue: 1, trackingFailures: 1 } };
    } else {
      const connection = await Connection.findById(attempt.connection)
        .select("origin supplier")
        .lean();
      const adapter = connection && vendors.adapter(connection);
      if (
        !adapter?.tracking ||
        adapter.key !== attempt.adapterKey ||
        !signingConfigured(attempt.connection)
      )
        throw Error("Tracking connection unavailable.");
      const result = await adapter.tracking(attempt.reference);
      // Pending is a no-op: no tracking claim, no ETA and no status change.
      if (result?.status !== "pending" || Object.keys(result).length !== 1)
        await ingest(result, attempt);
      changes = { $set: { trackingCheckedAt: new Date(), trackingFailures: 0 } };
    }
  } catch {
    // Do not store supplier text, response payloads or customer data.
    const failures = (attempt.trackingFailures || 0) + 1;
    const delay = Math.min(interval * 2 ** Math.min(4, failures - 1), 4 * 3600000);
    changes = { $set: { trackingDue: new Date(Date.now() + delay), trackingFailures: failures } };
  }
  await Attempt.updateOne(target, changes, { timestamps: false });
}

async function pollTracking() {
  // Claim by advancing the due date atomically. A crash costs one interval
  // and replayed provider events remain idempotent after a restart.
  for (let i = 0; i < 10; i++) {
    const attempt = await Attempt.findOneAndUpdate(
      { status: "purchased", trackingDue: { $lte: new Date() } },
      { $set: { trackingDue: new Date(Date.now() + interval) } },
      { sort: { trackingDue: 1 }, returnDocument: "after", timestamps: false },
    ).lean();
    if (!attempt) break;
    await refresh(attempt);
  }
}
module.exports = { interval, pollTracking };
