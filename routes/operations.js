"use strict";
const express = require("express");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const { periodReport, ledger, confirm } = require("../utils/operations");
const download = require("../utils/operations/export");
const { startOf, dateKey } = require("../utils/operations/ledger");
const { health } = require("../utils/operations/health");
const dispatch = require("../utils/operations/dispatch");
const supervisor = require("../utils/operations/supervisor");
const { Daily, Briefing, Revision } = require("../models/Operations");

const router = express.Router();
router.use(
  (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  },
  protect,
  adminOnly,
);

const automation = require("../utils/operations/automation");
router.get("/automation", async (_req, res) => {
  try { res.json({ success: true, ...await automation.overview() }); }
  catch { res.status(503).json({ success:false, message:"Unable to read automation controls." }); }
});
router.get("/automation/:brand/identity-review", async (req, res) => {
  if (!/^[a-f0-9]{24}$/i.test(req.params.brand)) return res.sendStatus(400);
  try {
    const rows = await require("../models/PartnerImport").Failure.find({
      connection:req.params.brand, open:true, identityReview:{ $type:"object" },
    }).select("+identityReview updatedAt").sort({ _id:1 }).limit(101).lean();
    res.json({success:true, more:rows.length > 100, rows:rows.slice(0,100).map(r=>r.identityReview)});
  } catch { res.status(503).json({success:false,message:"Identity review unavailable."}); }
});
router.put("/automation", async (req, res) => {
  try {
    await automation.change(req.body, req.user._id);
    res.json({ success: true });
  } catch (error) {
    res.status(error.conflict ? 409 : 503).json({ success:false, message:error.conflict
      ? error.message : "Save could not be confirmed. Refresh before trying again." });
  }
});

const recovery = require("../utils/operations/scheduleRecovery");
router.get("/schedule-recovery", async (_req,res) => {
  try { res.json({success:true,...await recovery.plan()}); }
  catch { res.status(503).json({success:false,message:"Unable to verify schedules."}); }
});
router.post("/schedule-recovery", async (req,res) => {
  try { res.json({success:true,...await recovery.restore(req.body?.fingerprint,req.user._id)}); }
  catch (e) { res.status(e.conflict ? 409 : 503).json({success:false,message:
    "Schedule recovery could not be confirmed. Review current schedules before retrying."}); }
});

router.use("/founder", require("./founder"));

const periods = ["today", "week", "month", "year"];
const read = (fn) => async (req, res) => {
  const { period = "today", limit = "25" } = req.query;
  if (
    !periods.includes(period) ||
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
  read(async ({ asOf, period }) => {
    const [ops, money] = await Promise.all([health(asOf), periodReport(period, asOf)]);
    return {
      ...money,
      roles: ops.roles,
      dispatch: await dispatch.summary(asOf, ops.roles).catch(() => null),
      counts: { ...ops.counts, ...money.counts },
    };
  }),
);
router.get("/marketplace", async (req, res) => {
  try {
    const result = await require("../utils/operations/marketplace").report(req.query);
    res.json({ success: true, ...result });
  } catch (error) {
    if (error.filter)
      return res.status(400).json({ success: false, message: "Choose valid marketplace filters." });
    res.status(503).json({ success: false, message: "Marketplace activity is temporarily unavailable." });
  }
});
router.get("/performance", read(({ asOf }) =>
  require("../utils/operations/performance").report(asOf)));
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
async function latestBriefing() {
  const row = await Briefing.findOne().sort({ _id: -1 }).lean();
  if (!row) return null;
  const { _id, ...values } = row;
  return { day: _id, ...values };
}

router.get(
  "/daily",
  read(async ({ limit }) => ({
    latestBriefing: await latestBriefing(),
    reports: (await Daily.find().sort({ _id: -1 }).limit(limit).lean()).map(
      ({ _id, ...row }) => ({ day: _id, ...row }),
    ),
  })),
);
router.get("/export", async (req, res) => {
  const { period = "today", format } = req.query;
  if (![...periods, "briefing"].includes(period) || !["pdf", "xlsx"].includes(format))
    return res.status(400).json({ success: false, message: "Choose a valid period and format." });

  try {
    let data;
    if (period === "briefing") {
      const briefing = await latestBriefing();
      if (!briefing)
        return res.status(404).json({ success: false, message: "No evening report is available yet." });
      data = { ...briefing, since: startOf("today", briefing.until) };
    } else {
      const until = new Date();
      const result = await periodReport(period, until);
      data = { ...result, since: startOf(period, until), until, recordedAt: new Date() };
    }
    const body = download[format](data);
    res.attachment("GymDrobe-" + period + "-" + dateKey(data.until) + "." + format)
      .type(format === "pdf" ? "application/pdf" :
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .send(body);
  } catch {
    res.status(503).json({ success: false, message: "Could not generate this report. Try again later." });
  }
});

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
