"use strict";

const { randomUUID } = require("node:crypto");
const { Event, Task } = require("../../models/DepartmentCase");
const { Message } = require("../../models/FounderInbox");
const { Lease, Briefing, Recovery } = require("../../models/Operations");
const { Audit } = require("../../models/PartnerImport");
const Order = require("../../models/Order");
const { slots, digest, orderNote, caseNote, eligible } = require("./founderNotes");
const { authorized, deliver, hash } = require("./founderDelivery");
const verification = require("./verificationUpdates");
const visibility = require("./manualVisibility");
let observedManual = false;

const minute = 60000;
function insert(note, prefs, now) {
  const { key, existingAlert, ...publicFields } = note;
  const fingerprint = hash(JSON.stringify(key));
  const queue = eligible(note, prefs, now);
  // Further transactions can add changes to a previously observed minute.
  // Refresh that inbox row in place without repeating delivery or resetting read state.
  const refresh = key[0] === "verification" && !queue;
  return { updateOne: {
    filter: { fingerprint },
    update: { ...(refresh ? { $set: publicFields } : {}), $setOnInsert: {
      ...(!refresh && publicFields), recordedAt: now, fingerprint, attempts: 0, delivery: queue ? "queued" : "inbox",
      ...(queue ? { grant: prefs.grant, retryAt: now } : {}),
    } },
    upsert: true,
  } };
}

async function save(notes, context) {
  if (!notes.length) return;
  await context.renew();
  await Message.bulkWrite(notes.map(note => insert(note, context.prefs, context.now)),
    { ordered: false });
}

async function capture(context, watermark) {
  const { now } = context;
  // Bounded overlap catches edits in flight. Replayed rows keep their original
  // delivery and read state because inserts are keyed by the observed transition.
  const since = watermark ? new Date(+watermark - 2 * minute) : new Date(+now - 10 * minute);
  const range = { $gte: since, $lte: now };
  await Order.find({ "metadata.demo": false, updatedAt: range })
    .select("metadata.demo status payment.status payment.method pricing.currency pricing.finalTotal refund.status returnRequest.status updatedAt")
    .lean().cursor().eachAsync(rows => save(rows.map(orderNote).filter(Boolean), context),
      { batchSize: 100 });
  await Event.find({ at: range }).lean().cursor().eachAsync(async rows => {
    const tasks = await Task.find({ _id: { $in: rows.map(e => e.caseId) } })
      .select("reason action code brand").lean();
    const byId = new Map(tasks.map(t => [t._id, t]));
    await save(rows.map(event => caseNote(event, byId.get(event.caseId))), context);
  }, { batchSize: 100 });

  // Restrict the new verification notices to the private admin inbox even
  // when the account has subscribed to email about other operations.
  for (const read of [verification.changes, verification.warnings]) {
    // A missing metric must not stop fulfilment notes or the daily report.
    const notices = await read(since, now).catch(() => {
      console.warn("Verification inbox check deferred.");
      return [];
    });
    for (let i = 0; i < notices.length; i += 100) await save(notices.slice(i, i + 100), context);
  }

  // One note per closed five-minute window across imports, never one per SKU.
  const boundary = at => Math.floor(+at / (5 * minute)) * 5 * minute;
  const from = boundary(since);
  const until = boundary(now);
  if (until <= from) return;
  const changes = await Audit.aggregate([
    { $match: {
      createdAt: { $gte: new Date(from), $lt: new Date(until) },
      type: { $in: ["imported", "restocked", "sold-out"] },
    } },
    { $group: { _id: {
      start: { $dateTrunc: { date: "$createdAt", unit: "minute", binSize: 5 } },
      kind: "$type",
    }, total: { $sum: 1 } } },
  ]).option({ maxTimeMS: 5000 });
  const windows = new Map();
  for (const { _id: { start, kind }, total } of changes) {
    const values = windows.get(+start) || {};
    values[kind] = total;
    windows.set(+start, values);
  }
  const notes = [...windows].map(([start, counts]) => ({
    key: ["inventory", start], at: new Date(start + 5 * minute),
    title: "Catalogue activity", severity: "info", path: "/admin/automatic-brand-importer",
    body: "Imports " + (counts.imported || 0) + " · Restocks " + (counts.restocked || 0) +
      " · Sold out " + (counts["sold-out"] || 0) + " in the last five minutes.",
  }));
  for (let i = 0; i < notes.length; i += 100) await save(notes.slice(i, i + 100), context);
}

async function prepareReport(context, state) {
  const { now, renew } = context;
  // A separate checkpoint lets the inbox continue while the existing evening
  // statement is being prepared. Recover one missed digest at a time.
  const previous = state.lastDay && new Date(state.lastDay);
  const [slot] = slots(now, previous);
  if (!slot) return null;
  let main = null;
  if (slot.h === 21) {
    main = await Briefing.findById(slot.key).lean();
    if (!main && now - slot.at < 10 * minute) return null;
  }
  const { report } = require("./index");
  if (!main) main = await report(slot.since, slot.at, renew, false);
  const supplemental = [];
  for (const extra of slot.extra)
    supplemental.push(await report(extra.since, extra.until, renew, false));
  const open = await Task.countDocuments({ state: { $ne: "resolved" } }).maxTimeMS(5000);
  const recovery = await Recovery.findById("supervisor").select("totals checkedAt").lean();
  const catalogue = now - recovery?.checkedAt < 10 * minute ? recovery.totals : null;
  if (slot.h !== 21) Object.assign(main.counts,
    await require("./traffic").summary({ $gte: slot.since, $lt: slot.at }).catch(() => null));
  // Use the same window as the briefing and reuse the closing snapshot if
  // available. Missing measurements must never read as zero changes.
  if (!Number.isInteger(main.counts.evidenceGained)) {
    const delta = await require("./supervisor").coverageEvents({
      $gte: slot.since, $lt: slot.at,
    }).catch(() => null);
    if (delta) Object.assign(main.counts, delta);
  }
  const notes = [digest(slot, main, supplemental, open, catalogue)];
  if (slot.h === 21) notes.push(await verification.daily(slot, now, main.counts, main.finance));
  await save(notes, context);
  return slot.at.toISOString();
}

async function tick() {
  const _id = "founder";
  const token = randomUUID();
  const now = new Date();
  const lock = () => new Date(Date.now() + 2 * minute);
  let state;
  try {
    state = await Lease.findOneAndUpdate({ _id, until: { $lte: now } },
      { $set: { token, heartbeat: now, until: lock() } },
      { upsert: true, returnDocument: "after" }).lean();
  } catch (err) {
    if (err.code === 11000) return false;
    throw err;
  }
  async function checkpoint(values) {
    const result = await Lease.updateOne({ _id, token }, { $set: values });
    if (!result.matchedCount) throw Error("Founder worker lease lost");
  }
  async function renew() {
    await checkpoint({ heartbeat: new Date(), until: lock() });
  }
  try {
    const prefs = await authorized();
    const context = { prefs, now, renew };
    await capture(context, state.watermark);
    // Persist the observation only after the private alert is durable.
    // A failed sample or inbox write must not erase the previous baseline.
    let manual;
    try {
      const sample = await visibility.snapshot(now);
      const note = visibility.note(state.manual, sample);
      if (note) await save([note], context);
      if (!observedManual || note)
        console.info("Manual product visibility", JSON.stringify(sample));
      observedManual = true;
      manual = sample;
    } catch {
      console.warn("Manual visibility check deferred.");
    }
    await checkpoint({ watermark: now, until: lock(), ...(manual && { manual }) });
    let reportError;
    try {
      const lastDay = await prepareReport(context, state);
      if (lastDay) await checkpoint({ lastDay, until: lock() });
    } catch (err) {
      reportError = err;
    }
    await renew();
    await deliver(prefs, now);
    if (reportError) throw reportError;
    await checkpoint({ lastWork: new Date(), until: new Date(Date.now() + 50000) });
    return true;
  } catch (err) {
    await checkpoint({ errorAt: new Date(), until: new Date(Date.now() + 30000) });
    throw err;
  }
}

function start() {
  const stopWatching = verification.watch(insert);
  let timer, work, stopped = false;
  function poll() {
    work = tick()
      .catch(() => console.warn("Founder inbox check deferred."))
      .finally(() => {
        if (!stopped) timer = setTimeout(poll, minute).unref();
      });
  }
  poll();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await Promise.all([stopWatching(), work]);
  };
}

module.exports = { start, tick, insert };
