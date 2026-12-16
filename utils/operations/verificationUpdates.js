"use strict";

// These notices stay in the private founder inbox. Only aggregate counters,
// approved brand labels and internal routes leave this module.
const { Audit, Connection, Job, Operator, Listing } = require("../../models/PartnerImport");
const { Sweep } = require("../../models/Performance");
const { Event, Task } = require("../../models/DepartmentCase");
const { Message } = require("../../models/FounderInbox");

const minute = 60000;
const maxTimeMS = 3500;
const count = n => Number.isSafeInteger(n) && n >= 0;
const importer = "/admin/automatic-brand-importer";
const path = id => /^[a-f0-9]{24}$/.test(String(id)) ? importer + "?source=" + id : importer;
const name = source => [source?.brand, source?.name].find(v =>
  typeof v === "string" && /^[\p{L}\p{M}0-9_.&' ()+-]{1,100}$/u.test(v)) || "Catalogue";

function changesNote(row, source) {
  const { _id: { connection, start }, gained, lost, enabled, disabled, restored, paused, started } = row;
  const parts = [];
  if (gained || lost) parts.push("Official MRP evidence gained for " + gained + " options and lost for " + lost + ".");
  if (enabled || disabled) parts.push("Purchase options enabled " + enabled + ", disabled " + disabled + ".");
  if (started) parts.push("New listings opened for sale · " + started + ".");
  if (restored || paused) parts.push("Listings returned to sale " + restored + ", paused " + paused + ".");
  if (!parts.length) return null;
  return {
    key: ["verification", String(connection), +start], at: row.latest || start,
    title: name(source) + " · Verification changes", severity: lost || paused || disabled ? "review" : "info",
    body: parts.join(" ") + " Changes during this minute. Check current eligibility in the importer.",
    path: path(connection), existingAlert: true,
  };
}

async function changes(since, now) {
  const boundary = t => new Date(Math.floor(+t / minute) * minute);
  const tally = type => ({ $sum: { $cond: [{ $eq: ["$type", type] }, 1, 0] } });
  const delta = key => ({ $sum: { $cond: [{ $eq: ["$type", "option-coverage"] }, "$after." + key, 0] } });
  // The founder watermark overlaps two minutes to catch late commits.
  // Notify on a committed activation, never on a draft or unchanged pass.
  const rows = await Audit.aggregate([
    { $match: { type: { $in: ["first-activation", "purchase-paused", "purchase-recovered", "option-coverage"] },
      createdAt: { $gte: boundary(since), $lte: now },
      listing: { $type: "objectId" }, connection: { $type: "objectId" } } },
    { $group: { _id: { connection: "$connection", start: { $dateTrunc: { date: "$createdAt", unit: "minute" } } },
      latest: { $max: "$createdAt" }, gained: delta("evidenceGained"), lost: delta("evidenceLost"),
      enabled: delta("optionsEnabled"), disabled: delta("optionsDisabled"),
      started: tally("first-activation"), restored: tally("purchase-recovered"), paused: tally("purchase-paused") } },
    { $sort: { "_id.start": 1 } },
  ]).option({ maxTimeMS });
  if (!rows.length) return [];
  const sources = await Connection.find({ _id: { $in: [...new Set(rows.map(r => String(r._id.connection)))] } })
    .select("name brand").maxTimeMS(maxTimeMS).lean();
  const byId = new Map(sources.map(c => [String(c._id), c]));
  return rows.map(r => changesNote(r, byId.get(String(r._id.connection)))).filter(Boolean);
}

async function warnings(since, now) {
  const range = { $gte: since, $lte: now };
  const [failures, probes] = await Promise.all([
    Audit.aggregate([
      { $match: { type: { $in: ["connection-failure", "sync-incomplete"] },
        createdAt: range, connection: { $type: "objectId" } } },
      { $group: { _id: "$connection", latest: { $max: "$createdAt" } } },
    ]).option({ maxTimeMS }),
    Sweep.find({ at: range, completedAt: { $type: "date" },
      checks: { $elemMatch: { name: "quote", status: "failed", failures: 1 } } })
      .select("at checks.name checks.checkedAt checks.status checks.failures").maxTimeMS(maxTimeMS).lean(),
  ]);
  const notes = [];
  for (const probe of probes) {
    if (!probe.checks.some(c => c.name === "quote" && c.status === "failed" &&
        c.failures === 1 && +c.checkedAt === +probe.at)) continue;
    notes.push({
      key: ["quote-check", +probe.at], at: probe.at, existingAlert: true, severity: "urgent",
      title: "Automated checkout check failed", path: "/admin/operations",
      body: "The checkout probe for PIN 673001 did not receive an eligible quote. Check the sample item, pricing and payment readiness.",
    });
  }
  if (!failures.length) return notes;
  const sources = await Connection.find({ _id: { $in: failures.map(f => f._id) } })
    .select("name brand lastSuccess").maxTimeMS(maxTimeMS).lean();
  const byId = new Map(sources.map(c => [String(c._id), c]));
  for (const failure of failures) {
    const source = byId.get(String(failure._id));
    if (!source || source.lastSuccess >= failure.latest) continue;
    // Another failure in the same outage keeps the original alert.
    notes.push({
      key: ["scan-error", String(failure._id), +source.lastSuccess || 0], at: failure.latest,
      title: name(source) + " · Catalogue check incomplete", severity: "review",
      body: "Review the source connection and the next permitted retry in the importer.",
      existingAlert: true, path: path(failure._id),
    });
  }
  return notes;
}

// Check the indexed active queue independently of slower catalogue scans.
// Only the existing worker may recover a lease. One durable alert per job.
async function checkLeases(insert, now = new Date()) {
  const jobs = await Job.find({ active: true, status: "running", $or: [
    { leaseUntil: { $type: "date", $lte: now } },
    { leaseUntil: null, updatedAt: { $lte: new Date(+now - 30000) } },
  ] }).select("connection leaseUntil updatedAt").maxTimeMS(maxTimeMS).lean();
  if (!jobs.length) return;
  const writes = jobs.map(job => insert({
    key: ["expired-job", String(job._id)], existingAlert: true,
    title: "Catalogue check interrupted", severity: "review",
    body: "No current job lease. The reliability lead monitors recovery from the saved checkpoint. Check the latest progress before restarting.",
    path: path(job.connection), at: now,
  }, null, now));
  await Message.bulkWrite(writes, { ordered: false });
}

function watch(insert) {
  let timer, task, stopped = false;
  function poll() {
    task = checkLeases(insert).catch(() => console.warn("Catalogue lease check deferred."))
      .finally(() => { if (!stopped) timer = setTimeout(poll, 30000).unref(); });
  }
  timer = setTimeout(poll, 5000).unref();
  return async () => { stopped = true; clearTimeout(timer); await task; };
}

async function scans(range) {
  // Only timed scans have a denominator. Partial jobs and legacy rows
  // cannot contribute to the measured rate of completed inspections.
  const [row] = await Job.aggregate([
    { $match: { scanFinishedAt: range, active: false, mode: { $in: ["sync", "import", "publish", "activate"] },
      status: { $in: ["needs-review", "completed"] }, scanError: { $in: ["", null] },
      failed: 0, inspectionErrors: 0, discoverySkipped: { $in: [null, 0] },
      inspectedProducts: { $gt: 0 }, inspectedVariants: { $gte: 0 },
      scanStartedAt: { $type: "date" }, $expr: { $gt: ["$scanFinishedAt", "$scanStartedAt"] } } },
    { $group: { _id: null, passes: { $sum: 1 }, inspected: { $sum: "$inspectedProducts" },
      variants: { $sum: "$inspectedVariants" }, ms: { $sum: { $subtract: ["$scanFinishedAt", "$scanStartedAt"] } } } },
  ]).option({ maxTimeMS });
  return row;
}

async function quotes(range) {
  // The performance worker reuses prior results between probes. Count
  // only actual, committed quote probes, never the intervening snapshots.
  const [row] = await Sweep.aggregate([
    { $match: { at: range, completedAt: { $type: "date" } } },
    { $unwind: "$checks" },
    { $match: { "checks.name": "quote", "checks.status": { $in: ["ok", "slow", "failed"] },
      $expr: { $eq: ["$at", "$checks.checkedAt"] } } },
    { $group: { _id: null, probes: { $sum: 1 },
      passed: { $sum: { $cond: [{ $eq: ["$checks.status", "failed"] }, 0, 1] } } } },
  ]).option({ maxTimeMS });
  return row;
}

// Use the briefing window for changes. A late report may be prepared on
// another day, so do not reuse today's activity counters from the dashboard.
async function activatedListings(range) {
  const [row] = await Audit.aggregate([
    { $match: { type: { $in: ["first-activation", "purchase-recovered"] },
      createdAt: range, connection: { $type: "objectId" }, listing: { $type: "objectId" } } },
    { $group: { _id: "$listing" } },
    { $count: "count" },
  ]).option({ maxTimeMS });
  return row?.count || 0;
}

async function marketSnapshot(now) {
  const { counts, since, asOf, jobs } = await require("./marketplace").report({ period: "today" }, now);
  const actions = jobs.filter(j => j.nextAction).map(j => name({ name: j.name }) + " · " + j.nextAction);
  return { ...counts, since, asOf, actions };
}

function dailyNote(slot, now, { jobs, checks, resolved, monitored, waiting, pulses, activations,
  market, discovered, orders, paid, finance, manual }) {
  const lines = [slot.key + " through 9 pm IST"];
  if (count(orders) && count(paid)) {
    const rupees = n => Number.isSafeInteger(n)
      ? "₹" + (n / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 }) : "pending";
    lines.push("Orders placed · " + orders + " · Paid in full · " + paid + ".");
    lines.push("Sales excluding cancellations · " + rupees(finance?.sales) +
      " · Receipts before refunds · " + rupees(finance?.received) +
      " · Estimated contribution · " + rupees(finance?.estimatedContribution) + ".");
  }
  if (count(discovered)) lines.push("New source listings discovered · " + discovered + ".");
  if (jobs && count(jobs.passes) && jobs.passes && count(jobs.inspected) && count(jobs.variants) && count(jobs.ms) && jobs.ms > 0)
    lines.push(jobs.passes + (jobs.passes === 1 ? " timed scan · " : " timed scans · ") + jobs.inspected + " product checks and " +
      jobs.variants + " variant checks including repeats. " +
      (jobs.inspected * minute / jobs.ms).toFixed(1) + " product checks per scan minute.");
  else lines.push("No completed scan timings available.");
  if (count(checks?.probes) && checks.probes && count(checks.passed) && checks.passed <= checks.probes)
    lines.push("Automated checkout quotes for PIN 673001 · " + checks.passed + "/" + checks.probes +
      " passed (" + (checks.passed * 100 / checks.probes).toFixed(1) + "%). No orders placed by these tests.");
  else lines.push("Checkout probe results unavailable.");
  if (count(activations)) lines.push("Distinct listings activated or restored · " + activations + ".");
  if (count(resolved)) lines.push("Independently verified case closures · " + resolved + ".");
  lines.push("At report preparation");
  if (market) {
    const measured = n => count(n) ? n : "unavailable";
    lines.push("Connected brands · " + measured(market.brands) + " · Imported products · " +
      measured(market.imported) + ".");
    const window = market.since && market.asOf ?
      "Added since midnight IST on " + require("./ledger").dateKey(market.since) + " · " +
        measured(market.added) + " · " : "";
    lines.push(window + "Being added · " +
      measured(market.adding) + " · Queued additions · " + measured(market.queued) + ".");
    lines.push("Shoppable products · " + measured(market.shoppable) + " · Shoppable variants · " +
      measured(market.variants) + " · On hold · " + measured(market.held) + " · Sold out · " +
      measured(market.sold) + ".");
    lines.push("Products awaiting MRP · " + measured(market.mrp) +
      " · Unconfirmed stock · " + measured(market.unknown) + ". These counts can overlap.");
  } else lines.push("Current sales availability unavailable.");
  if (count(manual?.active) && count(manual.activeWithStock) && count(manual.archived))
    lines.push("Separate manual listings · Active " + manual.active + " · Active with reported stock " +
      manual.activeWithStock + " · Marked archived " + manual.archived + ".");
  else lines.push("Manual listing counts unavailable.");
  if (count(monitored)) lines.push("Source listings excluding discontinued products · " + monitored + ".");
  if (count(waiting)) lines.push("Brand cases awaiting evidence · " + waiting +
    (waiting ? ". Review the missing MRPs for each affected brand." : "."));
  for (const id of ["inventory", "pricing"]) {
    const op = pulses?.find(row => row._id === id);
    const current = op?.heartbeat <= now && now - op.heartbeat < 90000;
    const failed = op?.errorAt && (!op.recoveredAt || op.errorAt > op.recoveredAt);
    lines.push((id === "pricing" ? "Pricing" : "Inventory") + " worker · " +
      (!current ? "No recent signal" : failed ? "Retrying" : "Recent heartbeat"));
  }
  if (market?.actions?.length) {
    lines.push("Next steps by brand", ...market.actions.slice(0, 25));
    if (market.actions.length > 25)
      lines.push((market.actions.length - 25) + " more in Marketplace Operations → View activity.");
  }
  return { key: ["verification-daily", slot.key], at: slot.at, title: "Daily verification report",
    body: lines.join("\n"), path: "/admin/operations", severity: "info", existingAlert: true };
}

async function daily(slot, now, counts, finance) {
  const range = { $gte: slot.since, $lt: slot.at };
  const [jobs, checks, resolved, monitored, waiting, pulses, activations, market, discovered, manual] = await Promise.all([
    scans(range).catch(() => null),
    quotes(range).catch(() => null),
    count(counts.caseVerified) ? counts.caseVerified :
      Event.countDocuments({ at: range, verified: true }).maxTimeMS(maxTimeMS).catch(() => null),
    Listing.countDocuments({ discontinued: { $ne: true } }).maxTimeMS(maxTimeMS).catch(() => null),
    Task.countDocuments({ state: "evidence", code: "mrp" }).maxTimeMS(maxTimeMS).catch(() => null),
    Operator.find({ _id: { $in: ["inventory", "pricing"] } }).select("heartbeat errorAt recoveredAt")
      .maxTimeMS(maxTimeMS).lean().catch(() => null),
    activatedListings(range).catch(() => null),
    marketSnapshot(now).catch(() => null),
    count(counts.imported) ? counts.imported :
      Listing.countDocuments({ createdAt: range }).maxTimeMS(maxTimeMS).catch(() => null),
    require("./manualVisibility").snapshot(now).catch(() => null),
  ]);
  return dailyNote(slot, now, { jobs, checks, resolved, monitored, waiting, pulses, activations,
    market, discovered, manual, orders: counts.orders, paid: counts.paid, finance });
}

module.exports = { changes, warnings, changesNote, watch, checkLeases, daily, dailyNote, scans };
