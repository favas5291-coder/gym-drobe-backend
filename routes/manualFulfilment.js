"use strict";
const express = require("express");
const { isObjectIdOrHexString } = require("mongoose");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const Order = require("../models/Order");
const { Line } = require("../models/ManualFulfilment");
const { invalid, edits, serialize } = require("../utils/partner/manualLine");
const { hydrate, indicators } = require("../utils/partner/manualMonitor");

const { pendingLines, transaction } = require("../utils/purchasing/policy");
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
    const rows = await hydrate(lines, true);
    const pending = await pendingLines(rows);
    const items = rows.map(({ order, line, result }) =>
      pending.has(String(line._id))
        ? serialize(
            order,
            { ...line, status: "Automatic purchasing" },
            { ...result, status: "Automatic purchasing" },
          )
        : serialize(order, line, result),
    );
    return {
      items,
      total,
      page: Number(page),
      pages: Math.ceil(total / limit),
    };
  }),
);

router.patch(
  "/:id",
  handle(async (req) => {
    if (!isObjectIdOrHexString(req.params.id))
      throw invalid("Invalid order line.");
    const original = await Line.findById(req.params.id).lean();
    if (!original) throw invalid("Order line not found.", 404);
    const [state] = await hydrate([original]);
    if (!state) throw invalid("Original order could not be verified.", 409);
    if ((await pendingLines([state])).size)
      throw invalid("This order is assigned to automatic purchasing.", 409);
    const changes = edits(state.order, original, req.body);
    const [latest] = await hydrate([{ ...original, ...changes }]);
    if (!latest || latest.result.status !== changes.status)
      throw invalid("This order has changed. Review it before saving.", 409);
    await transaction(async (session) => {
      const { Attempt } = require("../models/Purchasing");
      if (
        original.purchasedAt &&
        (await Attempt.exists({
          _id: original._id,
          status: "purchased",
        }).session(session))
      ) {
        if (
          ["purchasePaise", "supplierOrderNumber", "shippingPaise"].some(
            (k) => changes[k] !== undefined && changes[k] !== original[k],
          )
        )
          throw invalid(
            "Supplier receipt amounts and reference are already confirmed.",
            409,
          );
      }
      if (changes.purchasedAt) {
        await Attempt.updateOne(
          { _id: original._id, status: "review" },
          {
            $set: { status: "manual" },
            $unset: { reason: 1 },
            $push: { history: { status: "manual", at: new Date() } },
          },
          { session },
        );
        // Acquire the same write fence as the automatic purchase and cancellation.
        const result = await Order.updateOne(
          {
            _id: original.order,
            status: { $in: ["confirmed", "processing"] },
            "payment.status": "paid",
            "payment.amountDue": 0,
            "cancellation.status": { $ne: "cancelled" },
            "returnRequest.status": {
              $nin: ["requested", "approved", "completed"],
            },
            "refund.status": {
              $nin: ["pending", "refunded", "manual-required"],
            },
          },
          { $inc: { __v: 1 } },
          { session, timestamps: false },
        );
        if (!result.modifiedCount)
          throw invalid("Review this order before purchasing.", 409);
      }
      const applied = await Line.updateOne(
        { _id: original._id, version: original.version },
        {
          $set: { ...changes, ...indicators(latest.result) },
          $inc: { version: 1 },
          $push: {
            history: {
              by: req.user._id,
              at: new Date(),
              status: changes.status,
            },
          },
        },
        { session },
      );
      if (!applied.modifiedCount)
        throw invalid("This item has changed. Refresh the order first.", 409);
    });
    return {};
  }),
);
module.exports = router;
