"use strict";

const express = require("express");
const mongoose = require("mongoose");
const { createHash } = require("node:crypto");
const DeliveryEvent = require("../models/DeliveryEvent");
const Order = require("../models/Order");
const { Line } = require("../models/ManualFulfilment");
const { Attempt } = require("../models/Purchasing");
const { verify, project } = require("../utils/deliveryEvents");

const router = express.Router();
const invalid = (courierStatus) => {
  throw Object.assign(Error("Unmatched shipment"), { courierStatus });
};
async function accept(event, session) {
  const prior = await DeliveryEvent.findById(event.digest)
    .session(session)
    .lean();
  if (prior) {
    if (prior.bodyDigest !== event.bodyDigest) invalid(409);
    return { duplicate: true };
  }
  // A partner can use its opaque purchase reference instead of ever
  // receiving a customer's GymDrobe order number or cart composition.
  if (event.reference) {
    const attempt = await Attempt.findOne({
      connection: event.connection,
      reference: event.reference,
      status: "purchased",
      supplierOrderNumber: event.supplierOrderNumber,
    })
      .select("index order")
      .session(session)
      .lean();
    if (!attempt) invalid(404);
    event.index = attempt.index;
    event.orderId = attempt.order;
  }
  const order = await Order.findOne(
    event.reference
      ? { _id: event.orderId }
      : { orderNumber: event.orderNumber },
  )
    .select(
      "orderNumber items.product +items.sourcing +items.marketplace status directShipments payment.status payment.amountDue refund.status cancellation.status marketplaceResolutions returnRequest",
    )
    .session(session)
    .lean();
  if (!order) invalid(404);
  if (event.reference) event.orderNumber = order.orderNumber;
  const line = await Line.findOne({ order: order._id, index: event.index })
    .session(session)
    .lean();
  const { changes, lineChanges } = project(order, line, event);
  await DeliveryEvent.create(
    [
      {
        _id: event.digest,
        bodyDigest: event.bodyDigest,
        order: order._id,
        index: event.index,
        occurredAt: event.occurredAt,
        status: event.status,
      },
    ],
    { session },
  );
  if (lineChanges) {
    const applied = await Line.updateOne(
      { _id: line._id, version: line.version },
      {
        $set: lineChanges,
        $inc: { version: 1 },
        $push: {
          history: {
            at: new Date(event.occurredAt),
            status: lineChanges.status,
          },
        },
      },
      { session, runValidators: true },
    );
    if (!applied.matchedCount) invalid(409);
  }
  const update = { $set: changes, $inc: { __v: 1 } };
  if (changes.status && changes.status !== order.status) {
    update.$push = {
      "tracking.events": {
        status: changes.status,
        timestamp:
          changes["delivery.deliveredAt"] || new Date(event.occurredAt),
        description: "Shipment update confirmed by delivery partner.",
      },
    };
  }
  const applied = await Order.updateOne({ _id: order._id }, update, {
    session,
    runValidators: true,
  });
  if (!applied.matchedCount) invalid(409);
  return { duplicate: false };
}

router.post("/", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const keys = JSON.parse(process.env.GYMDROBE_DELIVERY_KEYS || "{}");
    const event = verify(req.body || {}, keys);
    event.bodyDigest = createHash("sha256")
      .update(req.body.payload)
      .digest("hex");
    const result = await mongoose.connection.transaction((session) =>
      accept({ ...event }, session),
    );
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(error.courierStatus || 503).json({ success: false });
  }
});
module.exports = router;
