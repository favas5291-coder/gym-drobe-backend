"use strict";

const { Connection, Job } = require("../../models/PartnerImport");
const { Lease, Briefing } = require("../../models/Operations");
const { Config, Preference } = require("../../models/ShoppingReminder");
const traffic = require("./traffic");
const access = require("./access");
const { Control, Policy, Attempt } = require("../../models/Purchasing");
const DeliveryEvent = require("../../models/DeliveryEvent");
const Ticket = require("../../models/SupportTicket");
const { overview } = require("../partner/operators");
const { liveEnabled } = require("../purchasing/adapter");
const quality = require("./quality");
const { scans } = require("./verificationUpdates");
const { lastObservation } = require("../paymentHealth");

const duties = {
  research: ["Catalogue", "On import and discovery", "Check catalogue sources"],
  listing: ["Merchandising", "After each import", "Review listing restrictions"],
  pricing: ["Merchandising", "Per brand schedule", "Check variant prices and MRP"],
  inventory: ["Stock", "Per brand schedule", "Check overdue sources"],
  purchasing: ["Fulfilment", "On order and reconciliation", "Review unconfirmed purchases"],
  delivery: ["Logistics", "On shipment updates", "Check tracking exceptions"],
  support: ["Customer care", "On request", "Answer escalated cases"],
  finance: ["Finance", "Daily close and revisions", "Review costs and receipts"],
  supervision: ["Operations", "Every 3 minutes", "Review incidents and recovery"],
  quality: ["Quality assurance", "Every 30 minutes", "Inspect checkout samples"],
  payments: ["Payments", "Every 5 minutes", "Check Razorpay health"],
  performance: ["Technology", "Per minute during traffic", "Review response times and errors"],
  security: ["Security", "Per minute during traffic", "Review denied or rate-limited requests"],
  reminders: ["Customer retention", "Scheduled by customer preference", "Review reminder delivery settings"],
  communications: ["Customer communications", "Every minute", "Check consent and the delivery queue"],
  founder: ["Founder updates", "Every minute", "Review the private inbox and alert settings"],
  speed: ["Speed and reliability", "Every minute", "Inspect checks and page timings"],
  reporting: ["Business intelligence", "9 PM IST", "Review sales, losses and priorities"],
};

const deliveryConfigured = () => {
  try {
    const entries = Object.entries(
      JSON.parse(process.env.GYMDROBE_DELIVERY_KEYS || "{}"),
    );
    return entries.some(
      ([id, key]) =>
        /^[a-f0-9]{24}$/.test(id) &&
        typeof key === "string" &&
        Buffer.byteLength(key) >= 32,
    );
  } catch {
    return false;
  }
};

const recent = (time, now, ms = 90000) =>
  time && +time <= now && now - time < ms;
// The importer hands an unstaged job to the reader, then a staged page to
// pricing. A saved job or a recently updated timestamp alone proves neither
// role is processing it. Never include the staged product data or lease token.
async function catalogueWork(at) {
  const [rows, finished] = await Promise.all([
    Job.aggregate([
      { $match: { active: true } },
      { $project: {
        pricing: { $eq: [{ $type: "$staged" }, "object"] },
        running: { $eq: ["$status", "running"] },
        _id: 0, leaseUntil: 1, due: 1,
      } },
    ]).option({ maxTimeMS: 3500 }),
    scans({ $gte: new Date(+at - 86400000), $lte: at }).catch(() => null),
  ]);
  const lanes = {};
  for (const id of ["research", "listing"]) {
    const lane = rows.filter(row => row.pricing === (id === "listing"));
    const leases = lane.filter(job => job.running && job.leaseUntil > at);
    const stalled = lane.filter(job => job.running ? !(job.leaseUntil > at) :
      job.due && at - job.due >= 90000);
    lanes[id] = {
      active: leases.length, stalled: stalled.length,
      queued: lane.length - leases.length - stalled.length,
      leaseUntil: leases.reduce((last, job) => job.leaseUntil > last ? job.leaseUntil : last, null),
    };
  }
  return { ...lanes, finished };
}

const freshness = {
  inventory: 90000, pricing: 90000, research: 90000, listing: 90000,
  purchasing: 300000, finance: 420000, supervision: 420000,
  quality: quality.interval + 420000, payments: 660000,
  communications: 300000, founder: 300000, speed: 300000,
};
const delayLabels = {
  stalled: "stalled", scanning: "with recent page progress", retrying: "retrying",
  failed: "with errors", scheduled: "scheduled during publication review", overdue: "overdue",
};
function roles(data, now) {
  const {
    catalogue,
    brands,
    work,
    latest,
    alerts,
    enabled,
    control,
    purchase,
    delivery,
    ticket,
    cases,
    finance,
    supervision,
    check,
    payment,
    activity,
    security,
    briefing,
    reminders,
    services = {},
    deliveryEnabled,
    purchasingEnabled,
  } = data;
  const inv = catalogue.inventory,
    price = catalogue.pricing;
  const role = (id, name, status, detail, heartbeat, lastWork, leaseUntil) => {
    const limit = freshness[id];
    const deadline = limit && heartbeat && +heartbeat + limit;
    const current = limit && recent(heartbeat, now, limit);
    const validUntil = current ? new Date(Math.min(deadline, leaseUntil || Infinity)) : null;
    const stale = limit && !current && ["Processing", "Active", "Monitoring"].includes(status);
    return {
      id,
      name,
      status: stale ? "No recent signal" : status,
      detail,
      department: duties[id][0],
      cadence: duties[id][1],
      action: duties[id][2],
      heartbeat: heartbeat || null,
      validUntil,
      lastWork: lastWork || null,
    };
  };
  const stage = (id, name, runner, detail) => {
    const lane = work?.[id];
    let status = "Waiting";
    if (!brands) status = "Not configured";
    else if (!recent(runner.heartbeat, now) || !lane) status = "No recent signal";
    else if (lane.stalled) status = "Delayed";
    else if (runner.status === "Retrying") status = "Retrying";
    else if (lane.active && lane.leaseUntil > now) status = "Processing";
    else if (lane.queued) status = "Queued";
    else if (
      latest?.failed ||
      latest?.discoverySkipped ||
      ["failed", "partial", "connection-required"].includes(latest?.status)
    )
      status = "Needs review";
    const queue = lane ? "At last check · " + lane.active + " leased · " + lane.queued +
      " queued · " + lane.stalled + " overdue. " : "Queue status unavailable. ";
    return role(id, name, status, queue + detail, runner.heartbeat, runner.lastWork, lane?.leaseUntil);
  };
  const ops = (id, name, val) =>
    role(
      id,
      name,
      val.status,
      [val.brands + " enabled", val.delayed + " delayed",
        ...Object.entries(val.delays || {}).map(([key, n]) => n + " " + delayLabels[key]),
      ].join(" · "),
      val.heartbeat,
      val.lastWork,
    );
  const purchaseStatus = !purchasingEnabled
    ? "Off"
    : control?.paused
      ? "Paused"
      : !enabled
        ? "Not configured"
        : !recent(control?.lastCheck, now, 300000)
          ? "No recent signal"
          : alerts
            ? "Needs review"
            : "Active";
  const financeStatus = !recent(finance?.heartbeat, now, 420000)
    ? "No recent signal"
    : finance.errorAt &&
        (!finance.lastWork || finance.errorAt > finance.lastWork)
      ? "Retrying"
      : recent(finance.lastWork, now, 420000)
        ? "Active"
        : "Checking";
  return [
    stage(
      "research",
      "Brand research",
      inv,
      "Discovery shares the inventory worker.",
    ),
    stage(
      "listing",
      "Product listing",
      price,
      work?.finished
        ? "Last 24 hours · " + work.finished.inspected + " product checks including repeats · " +
          work.finished.passes + " completed scans averaging " +
          (work.finished.ms / work.finished.passes / 1000).toFixed(1) + " s each across both stages."
        : "No complete scan timings available in the last 24 hours.",
    ),
    ops("pricing", "Pricing", price),
    ops("inventory", "Inventory", inv),
    role(
      "purchasing",
      "Supplier purchasing",
      purchaseStatus,
      enabled + " policies enabled · " + alerts + " purchases to review",
      control?.lastCheck,
      purchase?.updatedAt,
    ),
    role(
      "delivery",
      "Delivery tracking",
      deliveryEnabled ? "Waiting" : "Not configured",
      deliveryEnabled
        ? "Listens for signed shipment updates."
        : "Manual tracking is available.",
      null,
      delivery?.receivedAt,
    ),
    role(
      "support",
      "Customer support",
      cases ? "Needs review" : "Waiting",
      "On demand · " + cases + " open escalations",
      null,
      ticket?.updatedAt,
    ),
    role(
      "finance",
      "Finance",
      financeStatus,
      "Reconciles collections, refunds and recorded costs for non-test orders.",
      finance?.heartbeat,
      finance?.lastWork,
    ),
    role("supervision", "Operations supervisor",
      !recent(supervision?.heartbeat, now, 420000) ? "No recent signal" :
        supervision.errorAt && (!supervision.lastWork || supervision.errorAt > supervision.lastWork)
          ? "Retrying" : recent(supervision.lastWork, now, 420000) ? "Active" : "Checking",
      "Reviews automation signals and restores eligible interrupted schedules.",
      supervision?.heartbeat, supervision?.lastWork),
    role("quality", "Checkout quality",
      !recent(check?.checkedAt, now, quality.interval + 420000) ? "No recent signal" :
        check.defects ? "Needs review" : check.checked ? "Active" : "Waiting",
      check ? check.checked + " sampled · " + check.defects + " defects" : "Awaiting the first sample.",
      check?.checkedAt, check?.checkedAt),
    role("payments", "Payment monitoring",
      !recent(payment?.checkedAt, now, 660000) ? "No recent signal" :
        payment.alerts || !payment.checkoutEnabled ? "Needs review" : "Active",
      payment ? payment.mode + " · " + payment.alerts + " alerts" : "Awaiting payment checks.",
      payment?.checkedAt, payment?.checkedAt),
    role("performance", "Store performance",
      !activity ? "Waiting" : traffic.degradation(activity) ? "Needs review" : "Monitoring",
      activity ? activity.requests + " requests · " + activity.meanResponseMs + " ms mean over 15 min"
        : "No completed catalogue requests recorded in the last 15 min."),
    role("security", "Access monitoring",
      !security ? "Waiting" : accessConcern(security) ? "Needs review" : "Monitoring",
      security ? security.denied + " denied · " + security.limited + " rate limited over 15 min"
        : "No recent access sample. Only anonymous counts are collected."),
    role("reminders", "Shopping reminders",
      !reminders ? "Not configured" : reminders.paused ? "Paused" :
        !reminders.live ? "Test mode" : reminders.overdue ? "Needs review" : "Waiting",
      reminders ? reminders.overdue + " overdue opted-in reminders. No campaigns started from this panel."
        : "No reminder settings recorded."),
    ...[
      ["communications", "Customer communication manager"],
      ["founder", "Founder personal assistant"],
      ["speed", "Performance and speed manager"],
    ].map(([id, name]) => {
      const pulse = services[id];
      return role(id, name, pulse?.status || "No recent signal",
        pulse?.detail || "Awaiting the first check.", pulse?.heartbeat, pulse?.lastWork);
    }),
    role("reporting", "Daily business analysis",
      !briefing ? "Waiting" : recent(briefing.until, now, 25 * 3600000) ? "Up to date" : "Delayed",
      "Ranks confirmed sales and identifies losses where costs are known.",
      null, briefing?.recordedAt),
  ];
}

// Interpret a spike only as a signal for review. It never changes user access.
function accessConcern(row) {
  return !!row && (row.limited >= 10 ||
    (row.denied >= 20 && row.denied >= row.requests * 0.20));
}

async function reminderHealth(now) {
  const cfg = await Config.findById("store").select("paused dryRun").maxTimeMS(2500).lean();
  if (!cfg) return null;
  const overdue = await Preference.countDocuments({
    enabled: true, status: "scheduled", due: { $lt: new Date(+now - 15 * 60000) },
    expires: { $gt: now },
  }).maxTimeMS(2500);
  return { paused: cfg.paused, overdue, live: cfg.dryRun === false && process.env.REMINDER_LIVE_ALLOWED === "true" };
}

async function health(now = Date.now()) {
  const end = Math.floor(+now / 60000) * 60000;
  const range = { $gte: new Date(end - 15 * 60000), $lt: new Date(end) };
  const [
    catalogue,
    brands,
    work,
    latest,
    alerts,
    enabled,
    control,
    purchase,
    delivery,
    ticket,
    cases,
    finance,
    supervision,
    check,
    activity,
    security,
    briefing,
    reminders,
    services,
  ] = await Promise.all([
    overview(+now),
    Connection.countDocuments(),
    catalogueWork(new Date(now)).catch(() => null),
    Job.findOne({ scanFinishedAt: { $type: "date" }, active: false })
      .sort({ scanFinishedAt: -1 })
      .select("failed discoverySkipped status").maxTimeMS(3500)
      .lean(),
    Attempt.countDocuments({ status: { $in: ["uncertain", "review"] } }),
    Policy.countDocuments({ enabled: true }),
    Control.findById("global").select("paused lastCheck").lean(),
    Attempt.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
    DeliveryEvent.findOne()
      .sort({ receivedAt: -1 })
      .select("receivedAt")
      .lean(),
    Ticket.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
    Ticket.countDocuments({ status: "open", priority: "review" }),
    Lease.findById("finance").lean(),
    Lease.findById("supervisor").lean(),
    quality.latest().catch(() => null),
    traffic.summary(range).catch(() => null),
    access.summary(range).catch(() => null),
    Briefing.findOne().sort({ _id: -1 }).select("recordedAt until").maxTimeMS(2500).lean(),
    reminderHealth(now),
    require("./serviceMonitor").read(new Date(now)),
  ]);
  return {
    roles: roles(
      {
        catalogue,
        brands,
        work,
        latest,
        alerts,
        enabled,
        control,
        purchase,
        delivery,
        ticket,
        cases,
        finance,
        supervision,
        check,
        payment: lastObservation(),
        activity,
        security,
        briefing,
        reminders,
        services,
        deliveryEnabled: deliveryConfigured(),
        purchasingEnabled: liveEnabled(),
      },
      +now,
    ),
    counts: {
      brands,
      products: 0,
      variants: 0,
      purchasable: 0,
      visible: 0,
      missingMRP: 0,
      restocked: 0,
      ...catalogue.counts,
    },
  };
}

module.exports = { health, roles, accessConcern, reminderHealth, catalogueWork };
