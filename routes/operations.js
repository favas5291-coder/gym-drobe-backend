"use strict";
const express = require("express");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const { report, ledger, confirm } = require("../utils/operations");
const { startOf } = require("../utils/operations/ledger");
const { health } = require("../utils/operations/health");
const supervisor = require("../utils/operations/supervisor");
const { Daily, Revision } = require("../models/Operations");

const router = express.Router();
router.use(
  (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  },
  protect,
  adminOnly,
);

const read = (fn) => async (req, res) => {
  const { period = "today", limit = "25" } = req.query;
  if (
    !["today", "week", "month"].includes(period) ||
    typeof limit !== "string" ||
    !/^([1-9]|[1-9][0-9]|100)$/.test(limit)
  )
    return res
      .status(400)
      .json({ success: false, message: "Choose a valid period and limit." });
  const asOf = new Date(),
    since = startOf(period, asOf);
  try {
    const result = await fn({
      asOf,
      since,
      period,
      limit: Number(limit),
      params: req.params,
    });
    res.json({ success: true, asOf, since, period, ...result });
  } catch {
    res
      .status(503)
      .json({
        success: false,
        message: "Operations data is temporarily unavailable.",
      });
  }
};

router.get(
  "/",
  read(async ({ asOf, since }) => {
    const [ops, money] = await Promise.all([health(asOf), report(since, asOf)]);
    return {
      roles: ops.roles,
      counts: { ...ops.counts, ...money.counts },
      finance: money.finance,
    };
  }),
);
router.get(
  "/recovery",
  read(({ asOf }) => supervisor.restrictions(asOf)),
);
router.get(
  "/supervisor",
  read(({ asOf, limit }) => supervisor.history(asOf, limit)),
);
router.get(
  "/ledger",
  read(async ({ asOf, since, limit }) => ({
    entries: await ledger(since, asOf, limit),
  })),
);
router.get(
  "/ledger/:order/history",
  read(async ({ params, limit }) => {
    if (!/^[0-9a-f]{24}$/.test(params.order)) return { revisions: [] };
    return {
      revisions: await Revision.find({ order: params.order })
        .sort({ observedAt: -1 })
        .limit(limit)
        .lean(),
    };
  }),
);
router.get(
  "/daily",
  read(async ({ limit }) => ({
    reports: (await Daily.find().sort({ _id: -1 }).limit(limit).lean()).map(
      ({ _id, ...row }) => ({ day: _id, ...row }),
    ),
  })),
);
router.post("/ledger/:order/expenses", async (req, res) => {
  try {
    await confirm(req.params.order, req.user._id, req.body);
    res.json({ success: true });
  } catch (error) {
    res
      .status(error.expenseInput ? error.status : 503)
      .json({
        success: false,
        message: error.expenseInput
          ? error.message
          : "Could not confirm expenses. Refresh the ledger before retrying.",
      });
  }
});
module.exports = router;
