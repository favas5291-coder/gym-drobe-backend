"use strict";
const express = require("express");
const { isObjectIdOrHexString } = require("mongoose");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const Order = require("../models/Order");
const { Line } = require("../models/ManualFulfilment");
const { invalid, edits, review, awaitingReceipt } = require("../utils/partner/manualLine");
const { indicators } = require("../utils/partner/manualMonitor");

const { transaction } = require("../utils/purchasing/policy");
const { decisions } = require("../utils/purchasing/ownership");
const { Attempt } = require("../models/Purchasing");
const { key } = require("../utils/purchasing/rules");
const router = express.Router();
router.use(
  (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  },
  protect,
  adminOnly,
);

const handle = (fn) => async (req, res) => {
  try {
    res.json({ success: true, ...(await fn(req)) });
  } catch (error) {
    const status = error.manualInput ? error.status : 500;
    res.status(status).json({
      success: false,
      message:
        status === 500
          ? "Could not access manual purchases right now."
          : error.message,
    });
  }
};

router.get(
  "/",
  handle(async (req) => {
    const { filter = "open", page = "1", orderId } = req.query;
    if (
      typeof page !== "string" ||
      !/^[1-9]\d{0,5}$/.test(page) ||
      !["open", "all", "urgent", "completed"].includes(filter)
    )
      throw invalid("Choose a valid page and filter.");
    const match = {
      open: { open: true },
      all: {},
      urgent: { urgent: true },
      completed: { open: false },
    }[filter];
    if (orderId) {
      if (typeof orderId !== "string" || orderId.length > 120)
        throw invalid("Enter a valid order reference.");
      const order = await Order.findOne(
        isObjectIdOrHexString(orderId)
          ? { _id: orderId }
          : { orderNumber: orderId },
      )
        .select("_id")
        .lean();
      match.order = order?._id || null;
    }
    const limit = 25;
    const [lines, total] = await Promise.all([
      Line.find(match)
        .sort({ _id: -1 })
        .skip((Number(page) - 1) * limit)
        .limit(limit)
        .lean(),
      Line.countDocuments(match),
    ]);
    const items = (await decisions(lines, req.user._id)).map(row => row.view);
    return { items, total, page: Number(page), pages: Math.ceil(total / limit) };
  }),
);

const conflict = () => invalid("This line changed. Refresh the order first.", 409);
async function read(req, session = null) {
  if (!isObjectIdOrHexString(req.params.id)) throw invalid("Invalid order line.");
  const line = await Line.findById(req.params.id).session(session).lean();
  if (!line) throw invalid("Order line not found.", 404);
  if (session && req.body?.version !== line.version) throw conflict();
  const [row] = await decisions([line], req.user._id, session);
  if (!row) throw conflict();
  return row;
}
router.get("/:id", handle(async req => ({ item: (await read(req)).view })));

// Read only. Never send a customer, order or user-provided URL to the adapter.
// Re-read ownership after network I/O so a late response cannot revive a claim.
const inspecting = new Set();
router.post("/:id/recheck", handle(async req => {
  const row = await read(req);
  const {view, listing, connection, line, order} = row;
  if (!view.assignedToMe || !view.sourceUrl || !listing || !connection ||
      view.version !== req.body?.version) throw conflict();
  const key = String(connection._id);
  if (inspecting.has(key) || inspecting.size >= 3)
    throw invalid("Another stock check is running. Please retry shortly.", 429);
  inspecting.add(key);
  try {
    const {Connection} = require("../models/PartnerImport");
    const source = await Connection.findById(connection._id).select("+credential").lean();
    if (!source || source.paused || source.awaitingPublication || source.origin !== connection.origin ||
        String(source.supplier) !== String(connection.supplier)) throw conflict();
    let raw;
    try { raw = await require("../utils/partner/adapters").liveProduct(source, listing); }
    catch { throw invalid("Live stock could not be confirmed. Check the brand before purchasing.", 503); }
    const latest = await read(req);
    if (!latest.view.assignedToMe || latest.view.version !== view.version ||
        latest.view.sourceUrl !== view.sourceUrl || latest.listing?.canonical !== listing.canonical ||
        latest.view.currentPrice !== view.currentPrice || latest.view.availability !== view.availability)
      throw conflict();
    const observation = require("../utils/partner/manualLine").liveObservation(
      order, line, listing, connection, raw, view);
    return {observation};
  } finally {
    // Give a brand at least a second between completed interactive reads.
    setTimeout(() => inspecting.delete(key), 1000).unref();
  }
}));

// Serialize with order cancellation and the worker's reservation. The line
// version never resets, including after an explicit release back to automation.
async function write(req, action) {
  await transaction(async session => {
    const row = await read(req, session);
    const { order, line, attempt, view, connection, listing } = row;
    const by = req.user._id, at = new Date();
    const owner = line.assignedTo;
    const fields = {};
    let audit;
    let transition;
    if (action === "claim") {
      if (!view.canClaim) throw conflict();
      if (attempt?.status === "checking") {
        // Fence submissions now, but don't hand out the URL until the worker
        // acknowledges the stop, including on restart after a dead lease.
        fields.handoverTo = by;
        transition = "stopping";
        audit = "Requested manual takeover";
      } else {
        fields.assignedTo = by;
        fields.released = false;
        transition = "manual";
        audit = "Claimed for manual purchase";
      }
    } else if (action === "release") {
      if (!view.canRelease || req.body.confirmed !== true)
        throw invalid("Confirm that no supplier order was sent before releasing.", 409);
      fields.assignedTo = null;
      fields.released = true;
      transition = "released";
      audit = "Released to automation";
    } else {
      if (!view.allowedStatuses.includes(req.body.status) ||
          (owner && !view.assignedToMe)) throw conflict();
      // A reported submission locks this line until the assigned operator
      // supplies the receipt. This endpoint never places a supplier order.
      if (req.body.status === awaitingReceipt && (req.body.submitted !== true ||
          Object.keys(req.body).some(key => !["version", "status", "submitted"].includes(key))))
        throw invalid("Confirm the submission before locking this item for review.", 409);
      if (req.body.status === "Purchased" && view.receiptOnly && req.body.receiptConfirmed !== true)
        throw invalid("Confirm an existing receipt for this exact item. Do not order again.", 409);
      const changes = edits(order, line, req.body, at);
      if (!line.purchasedAt && !changes.purchasedAt &&
          ["supplierOrderNumber", "purchasePaise"].some(k => changes[k] != null))
        throw invalid("Save supplier receipt details with the Purchased status.");
      if (line.purchasedAt && (changes.supplierOrderNumber != null &&
          changes.supplierOrderNumber !== line.supplierOrderNumber ||
          (attempt?.status === "purchased" && ["purchasePaise", "shippingPaise"]
            .some(k => changes[k] != null && changes[k] !== line[k]))))
        throw invalid("The confirmed supplier receipt cannot be replaced.", 409);
      const result = review(order, { ...line, ...changes }, listing, connection);
      if (result.status !== changes.status) throw conflict();
      Object.assign(fields, changes, indicators(result));
      audit = view.receiptOnly && fields.purchasedAt ? "Supplier receipt reconciled" : fields.status;
    }
    const fence = await Order.updateOne(
      { _id: line.order }, { $inc: { __v: 1 } }, { session, timestamps: false },
    );
    if (!fence.modifiedCount) throw conflict();
    const applied = await Line.updateOne(
      { _id: line._id, version: line.version, status: line.status },
      {
        $set: fields,
        $inc: { version: 1 },
        $push: { history: { by, at, status: audit } },
      },
      { session },
    );
    if (!applied.modifiedCount) throw conflict();
    if (transition) {
      const event = { status: transition, at };
      if (attempt) {
        const updated = await Attempt.updateOne(
          { _id: line._id, status: attempt.status, submittedAt: null, purchasedAt: null },
          {
            // A stopping worker must still acknowledge its original version.
            $set: { status: transition,
              ...(transition === "stopping" ? {} : { claimVersion: line.version + 1 }) },
            $unset: { reason: 1, ...(transition === "stopping" ? {} : { due: 1 }) },
            $push: { history: event },
          },
          { session },
        );
        if (!updated.modifiedCount) throw conflict();
      } else {
        const item = order.items[line.index];
        await Attempt.create([{
          _id: line._id, line: line._id, order: line.order, index: line.index,
          connection: item.sourcing.connection, orderNumber: order.orderNumber,
          brand: item.brand, reference: key(line.order, line.index),
          status: transition, claimVersion: line.version + 1, history: [event],
        }], { session });
      }
    } else if (!line.purchasedAt) {
      const receipt = await Attempt.updateOne(
        { _id: line._id, status: "manual", claimVersion: line.version,
          submittedAt: null, purchasedAt: null },
        {
          $set: { claimVersion: line.version + 1,
            ...(fields.purchasedAt ? { purchasedAt: fields.purchasedAt } : {}) },
          ...(fields.purchasedAt ? { $push: { history: { status: "Manual receipt recorded", at } } } : {}),
        },
        { session },
      );
      if (!receipt.modifiedCount) throw conflict();
    }
  });
  return {};
}
router.post("/:id/claim", handle(req => write(req, "claim")));
router.post("/:id/release", handle(req => write(req, "release")));
router.patch("/:id", handle(req => write(req, "edit")));
module.exports = router;
