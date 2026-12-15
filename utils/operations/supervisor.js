"use strict";

const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const mongoose = require("mongoose");
const { Audit, Job, Connection, Listing } = require("../../models/PartnerImport");
const { Lease, Observation, Recovery } = require("../../models/Operations");
const recovery = require("./recovery");
const quality = require("./quality");
const dispatch = require("./dispatch");
const access = require("./access");
const { accessConcern, reminderHealth } = require("./health");
const { collect } = require("./alerts");
const traffic = require("./traffic");
const { settings, Snapshot } = require("../reviewImports");

const minute = 60000;
const id = "supervisor";
const interval = 3 * minute;
const timeout = 4000;

// Order is intentional. A potentially duplicated order takes precedence
// over a stalled import. Persist only counts and stable categories.
const responsibilities = {
  delivery: ["Delivery exceptions", "Review overdue and disrupted shipments before updating tracking.", "purchasing"],
  reminders: ["Reminder delivery is late", "Review the queue and recheck consent before retrying.", "health"],
  reporting: ["Daily briefing delayed", "Review the reporting worker and the latest saved briefing.", "health"],
  uncertain: ["Purchasing", "Unconfirmed purchases. Check supplier records before reordering.", "purchasing"],
  payments: ["Payments", "Check payment authentication, capture and webhook health.", "health"],
  security: ["Access monitoring", "Review the access monitor for elevated denials or rate limiting.", "health"],
  quality: ["Checkout quality", "Check product selection, checkout amounts and the last inspection time.", "health"],
  urgent: ["Fulfilment", "Urgent order lines. Review stock, cost and delivery changes.", "purchasing"],
  support: ["Customer support", "Escalated tickets awaiting a response.", "support"],
  review: ["Purchasing", "Purchases awaiting a decision.", "purchasing"],
  communications: ["Customer messages", "Check delivery failures and preference changes before retrying.", "health"],
  founder: ["Founder updates", "Check report generation and the private delivery channel.", "health"],
  speed: ["Storefront speed", "Inspect slow or overdue checks and verify the affected route.", "health"],
  workers: ["Technical maintenance", "Missing or failed worker signals. Check automation health.", "health"],
  stalled: ["Recovery", "Overdue catalogue jobs. Check the last successful sync.", "inventory"],
  api: ["Store performance", "Elevated slow responses or server errors in the catalogue API.", "history"],
  reviews: ["Reviews", "Review exports could not refresh. Check feed permissions.", "research"],
  integrations: ["Brand research", "Connections reporting errors. Check the source settings.", "research"],
  recovery: ["Purchase checks", "Purchase monitoring did not finish. Check the last recorded snapshot.", "health"],
  blocked: ["Listing", "Blocked listings. Review the shared catalogue requirements.", "listing"],
  slow: ["Technical maintenance", "Slow supervisor check. Review database and runner load.", "health"],
};

function evaluate(groups, previous, now) {
  const before = new Map((previous?.issues || []).map((item) => [item.code, item]));
  const issues = [];
  for (const code of Object.keys(responsibilities)) {
    const count = groups[code]?.length;
    if (!count) continue;
    issues.push({ code, count: Math.min(count, 101), since: before.get(code)?.since || now });
    before.delete(code);
  }
  return { issues, cleared: Array.from(before.keys()) };
}

function last15(now) {
  const end = Math.floor(+now / minute) * minute;
  return { $gte: new Date(end - 15 * minute), $lt: new Date(end) };
}

async function inspect(now) {
  const old = new Date(+now - 5 * minute);
  const keys = settings().filter((rule) => rule.rights !== "link").map((rule) => rule.key);
  const [groups, stalled, blocked, recent, reviews, security, delivery, reminders, briefing, services] = await Promise.all([
    collect(now),
    Job.find({
      active: true,
      $or: [
        { status: "running", leaseUntil: { $lt: old } },
        { status: "running", leaseUntil: null, updatedAt: { $lt: old } },
        { status: { $in: ["queued", "partial"] }, due: { $lt: old } },
        { status: { $in: ["queued", "partial"] }, due: null, updatedAt: { $lt: old } },
      ],
    }).select("_id").limit(101).maxTimeMS(timeout).lean(),
    Listing.find({
      publicationState: "blocked",
      discontinued: { $ne: true },
      "overrides.unpublish": { $ne: true },
    }).select("_id").limit(101).maxTimeMS(timeout).lean(),
    traffic.summary(last15(now)),
    keys.length ? Snapshot.find({ _id: { $in: keys }, lastFailure: { $type: "date" } })
      .select("_id").limit(101).maxTimeMS(timeout).lean() : [],
    access.summary(last15(now)),
    require("../../models/ManualFulfilment").Line.find({ open: true, $or: [
      { status: "Delivery issue" },
      { status: { $in: ["Shipped", "Out for delivery", "Awaiting dispatch"] },
        expectedDeliveryDate: { $lt: new Date(+now - 86400000) } },
    ] }).select("_id").limit(101).maxTimeMS(timeout).lean(),
    reminderHealth(now),
    require("../../models/Operations").Briefing.findOne().sort({ _id: -1 })
      .select("until").maxTimeMS(timeout).lean(),
    require("./serviceMonitor").read(now),
  ]);
  groups.services = services;
  for (const [code, signal] of Object.entries(services))
    if (signal.alert) groups[code] = { length: signal.count };
  if (delivery.length) groups.delivery = delivery;
  if (reminders?.live && !reminders.paused && reminders.overdue) groups.reminders = { length: reminders.overdue };
  if ((!briefing && process.uptime() > 900) || now - briefing?.until > 25 * 3600000) groups.reporting = [true];
  if (accessConcern(security)) groups.security = { length: security.denied + security.limited };
  return { ...groups, stalled, blocked, reviews, api: traffic.degradation(recent) ? [true] : [] };
}

// The normal worker owns expired leases and transient retries. A missing
// due date or lease expiry falls outside its eligibility query. Repair only
// these orphaned schedules, retaining the cursor and existing job identity.
async function restoreSchedules(now, session) {
  const old = new Date(+now - 5 * minute);
  const orphan = {
    mode: "sync", active: true, attempts: 0, updatedAt: { $lt: old },
    leaseUntil: null, scanError: { $in: [null, ""] },
    $or: [
      { status: "queued", lease: null, due: null },
      { status: "running", due: { $lte: old } },
    ],
  };
  // Join before limiting so paused sources cannot starve eligible jobs.
  const jobs = await Job.aggregate([
    { $match: orphan },
    { $project: { connection: 1 } },
    { $lookup: {
      from: Connection.collection.name, localField: "connection", foreignField: "_id",
      pipeline: [
        { $match: {
          paused: { $ne: true }, interval: { $gt: 0 }, repairEnabled: true,
          lastSuccess: { $type: "date" }, failures: 0, lastError: { $in: [null, ""] },
        } },
        { $project: { _id: 1 } },
      ], as: "source",
    } },
    { $match: { "source.0": { $exists: true } } },
    { $limit: 5 },
    { $project: { connection: 1 } },
  ]).session(session).option({ maxTimeMS: timeout });
  let count = 0;
  for (const job of jobs) {
    const type = "schedule-restored";
    if (await Audit.exists({ type, job: job._id }).session(session).maxTimeMS(timeout)) continue;
    const saved = await Job.updateOne({ ...orphan, _id: job._id }, {
      $set: { status: "queued", due: now, lease: null },
      $inc: { __v: 1 },
    }, { session, maxTimeMS: timeout });
    if (saved.modifiedCount !== 1) continue;
    await Audit.create([{
      type, connection: job.connection, job: job._id,
      message: "Supervisor restored the missing sync schedule. Worker completion is pending.",
    }], { session });
    count++;
  }
  return count;
}

async function tick(now = new Date()) {
  const token = randomUUID();
  const start = performance.now();
  try {
    await Lease.findOneAndUpdate(
      { _id: id, until: { $lte: now } },
      { $set: { token, heartbeat: now, until: new Date(+now + 2 * minute) } },
      { upsert: true, maxTimeMS: timeout },
    );
  } catch (err) {
    if (err.code === 11000) return false;
    throw err;
  }
  try {
    const [groups, previous, snapshot, inspection] = await Promise.all([
      inspect(now),
      Observation.findOne().sort({ checkedAt: -1 }).maxTimeMS(timeout).lean(),
      recovery.scan(now).catch(() => null),
      quality.sample(now).catch(() => null),
    ]);
    // A failed read never clears the previous data or claims zero issues.
    if (!snapshot) groups.recovery = [true];
    if (!inspection || inspection.result.defects)
      groups.quality = { length: inspection?.result.defects || 1 };
    groups.checkoutDefects = inspection?.result.defects;
    groups.qualityCheckedAt = inspection?.result.checkedAt;
    const payment = require("../paymentHealth").lastObservation();
    groups.paymentsHealthy = !!(payment?.checkoutEnabled && !payment.alerts && now - payment.checkedAt < 660000);
    if (process.uptime() > 660 && !groups.paymentsHealthy && !groups.payments.length) groups.payments = [true];
    const assignments = await dispatch.plan(groups, responsibilities, now).catch(() => null);
    if (!assignments) groups.recovery = [true];
    let counts;
    await mongoose.connection.transaction(async (session) => {
      const requeued = groups.stalled.length && process.env.GYMDROBE_SUPERVISOR_REPAIR !== "false"
        ? await restoreSchedules(now, session) : 0;
      const elapsedMs = Math.round(performance.now() - start);
      const result = evaluate({ ...groups, slow: elapsedMs > 5000 ? [true] : [] }, previous, now);
      const saved = await Lease.updateOne(
        { _id: id, token, until: { $gt: new Date() } },
        { $set: { lastWork: now, until: new Date(+now + interval) } },
        { session, maxTimeMS: timeout },
      );
      if (saved.matchedCount !== 1) throw Error("Supervisor lease expired");
      if (assignments) counts = await dispatch.persist(assignments, now, session);
      const observation = { checkedAt: now, elapsedMs, requeued, ...result };
      if (snapshot) {
        const { restricted, withStock, soldOut, unknown, missingMRP } = snapshot.totals;
        Object.assign(observation, { restricted, withStock, soldOut, unknown, missingMRP });
        await Recovery.updateOne({ _id: id }, { $set: {
          checkedAt: now, totals: snapshot.totals,
          brands: snapshot.brands.slice(0, 100), brandCount: snapshot.brands.length,
        } }, { upsert: true, session, maxTimeMS: timeout });
      }
      if (inspection?.save) await inspection.save(session);
      await Observation.create([observation], { session });
    }, { maxCommitTimeMS: timeout });
    if (counts) console.info("Department dispatch", JSON.stringify(counts));
    else console.warn("Department dispatch deferred.");
    return true;
  } catch (error) {
    await Lease.updateOne(
      { _id: id, token },
      { $set: { errorAt: new Date(), until: new Date(Date.now() + minute) } },
      { maxTimeMS: timeout },
    );
    throw error;
  }
}

async function summary(range) {
  const [row] = await Observation.aggregate([
    { $match: { checkedAt: range } },
    { $group: {
      _id: null,
      checks: { $sum: 1 },
      flaggedChecks: { $sum: { $cond: [{ $gt: [{ $size: "$issues" }, 0] }, 1, 0] } },
      clearedGroups: { $sum: { $size: "$cleared" } },
      schedulesRestored: { $sum: "$requeued" },
    } },
    { $project: { _id: 0 } },
  ]).option({ maxTimeMS: timeout });
  const [latest, events] = await Promise.all([
    Observation.findOne({ checkedAt: range, restricted: { $exists: true } })
      .sort({ checkedAt: -1 }).select("restricted withStock unknown soldOut missingMRP checkedAt -_id")
      .maxTimeMS(timeout).lean(),
    recovery.transitions(range.$gte, range.$lt).catch(() => null),
  ]);
  const totals = row || { checks: 0 };
  Object.assign(totals, await dispatch.metrics(range).catch(() => null));
  Object.assign(totals, await coverageEvents(range));
  if (latest) totals.recovery = latest;
  if (events) {
    totals.purchaseRecovered = 0;
    totals.purchasePaused = 0;
    for (const item of events)
      totals[item._id.type === "purchase-recovered" ? "purchaseRecovered" : "purchasePaused"] += item.count;
  }
  return totals;
}

async function restrictions(now) {
  const latest = await Recovery.findById(id).select("-_id").maxTimeMS(timeout).lean();
  return { snapshot: latest, stale: !latest || now - latest.checkedAt > 2 * interval };
}

async function history(now, limit) {
  const [rows, responses, state, check] = await Promise.all([
    Observation.find().sort({ checkedAt: -1 }).limit(limit).maxTimeMS(timeout).lean(),
    traffic.summary(last15(now)),
    Lease.findById(id).select("errorAt").maxTimeMS(timeout).lean(),
    quality.latest().catch(() => null),
  ]);
  const latest = rows[0];
  const failed = state?.errorAt && (!latest || state.errorAt > latest.checkedAt);
  return {
    responses,
    quality: check,
    stale: !latest || now - latest.checkedAt > 2 * interval,
    errorAt: failed ? state.errorAt : null,
    recent: rows.map(({ checkedAt, elapsedMs, issues, cleared, requeued }) => ({
      checkedAt, elapsedMs, requeued,
      cleared: cleared.map((code) => responsibilities[code]?.[0] || code),
      issues: issues.map(({ code, count, since }) => {
        const [owner, message, tool] = responsibilities[code] || ["Operations", "Check past reports.", "health"];
        return { code, count: Math.min(count, 100), more: count > 100, since, owner, message, tool };
      }),
    })),
  };
}

function start() {
  let stopped = false, work, delay = minute;
  function poll() {
    work = tick()
      .then(() => { delay = minute; })
      .catch(() => {
        delay = Math.min(15 * minute, 2 * delay);
        console.warn("Operations supervision deferred.");
      })
      .finally(() => {
        if (!stopped) timer = setTimeout(poll, delay).unref();
      });
  }
  let timer = setTimeout(poll, 10000).unref();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await work;
  };
}

async function coverageEvents(range) {
  const totals = {};
  const counters = ["evidenceGained", "evidenceLost", "optionsEnabled", "optionsDisabled"];
  const [deltas] = await Audit.aggregate([
    { $match: { type: "option-coverage", createdAt: range } },
    { $group: { _id: null, ...Object.fromEntries(counters.map(k => [k, { $sum: "$after." + k }])) } },
  ]).option({ maxTimeMS: timeout });
  for (const key of counters) totals[key] = deltas?.[key] || 0;
  return totals;
}

module.exports = { start, tick, summary, history, evaluate, restrictions, coverageEvents };
