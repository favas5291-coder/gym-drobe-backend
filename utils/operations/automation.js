"use strict";
const { Control, Attempt, Policy } = require("../../models/Purchasing");
const { Connection, Failure } = require("../../models/PartnerImport");
const { activeJobs, delayReason } = require("../partner/refreshHealth");
const { transaction } = require("../purchasing/policy");
const fields = ["automation", "catalogue", "drafts", "outreach"];
const enabled = (state, field) => state?.automation !== false && state?.[field] !== false;
const conflict = () => Object.assign(new Error("Settings changed. Refresh and try again."), { conflict: true });

// The pre-existing purchasing stop remains independent and always wins.
// The first reader creates the durable fence before a worker can write.
async function read() {
  const row = await Control.findById("global").select("-changes").lean();
  if (row) return row;
  try {
    return await Control.findOneAndUpdate({ _id: "global" }, { $setOnInsert: { paused: false } },
      { upsert: true, returnDocument: "after" }).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    return Control.findById("global").orFail().lean();
  }
}

async function change(body, actor) {
  const { field, value, revision } = body || {};
  if (!fields.includes(field) || typeof value !== "boolean" ||
      !Number.isSafeInteger(revision) || revision < 0 || !actor) throw conflict();
  await read();
  await transaction(async session => {
    const state = await Control.findById("global").session(session).lean();
    if ((state.revision || 0) !== revision || (state[field] !== false) === value) throw conflict();
    const at = new Date();
    const patch = { [field]: value, changedBy: actor, changedAt: at };
    // Prevent orders and reminders that accrued during manual operation from
    // being replayed when the owner returns control to workers.
    if (value && field === "automation") patch.resumedAt = at;
    if (value && ["automation", "outreach"].includes(field)) patch.outreachAfter = at;
    await Control.updateOne({ _id: "global" }, {
      $set: patch, $inc: { revision: 1 },
      $push: { changes: { $each: [{ actor, at, field, enabled: value }], $slice: -100 } },
    }, { session });
  });
}

async function checkpoint(field, state, session) {
  if (!state) return;
  // Write in the same transaction as the catalogue commit. A concurrent
  // pause aborts/retries the transaction with the original observed revision.
  const filter = { _id: "global", automation: { $ne: false }, [field]: { $ne: false } };
  if (state.revision) filter.revision = state.revision;
  else filter.$or = [{ revision: 0 }, { revision: { $exists: false } }];
  const result = await Control.updateOne(filter, { $inc: { checkpoint: 1 } }, { session });
  if (!result.matchedCount) throw Object.assign(Error("Automation setting changed."), { code: "OWNER_PAUSED" });
}

async function overview() {
  const [state, brands, jobs, locked, policies, conflicts] = await Promise.all([
    read(),
    Connection.find().select("name paused interval syncStock syncPrice createdAt lastStockSync lastPriceSync nextRun failures lastError awaitingPublication").lean(),
    activeJobs(),
    Attempt.countDocuments({ status: { $in: ["checking", "stopping", "submitted", "uncertain"] } }),
    Policy.countDocuments({ enabled: true, preference: { $ne: "manual" } }),
    Failure.aggregate([
      { $match: { open:true, identityReview:{ $type:"object" } } },
      { $group:{ _id:"$connection", total:{ $sum:1 } } },
    ]).option({maxTimeMS:3000})
  ]);
  const now = Date.now();
  return {
    revision: state.revision || 0, changedAt: state.changedAt, changedBy: state.changedBy,
    settings: Object.fromEntries(fields.map(k => [k, state[k] !== false])),
    spendingPaused: state.paused === true, live: require("../purchasing/adapter").liveEnabled(),
    lastPurchaseCheck: state.lastCheck, policies, locked,
    brands: brands.map(b => {
      const job = jobs.get(String(b._id));
      const dates = [b.syncStock && (b.lastStockSync || b.createdAt), b.syncPrice && (b.lastPriceSync || b.createdAt)].filter(Boolean);
      const overdue = Boolean(b.interval && dates.some(d => now - d > b.interval * 60000 + 120000));
      return { id: b._id, name: b.name, price: b.lastPriceSync, stock: b.lastStockSync,
        identityReviews: conflicts.find(c => String(c._id)===String(b._id))?.total || 0,
        next: b.nextRun, page: job?.page, lastRead: job?.observedAt,
        state: b.paused ? "Brand paused" : !enabled(state,"catalogue") ? "Manual" :
          delayReason(b, job, overdue, now) || job?.status || (b.nextRun ? "scheduled" : "idle") };
    })
  };
}
async function maySend(createdAt) {
  const state = await read();
  return enabled(state,"outreach") && (!state.outreachAfter || !createdAt || +createdAt > +state.outreachAfter);
}
module.exports = { maySend, enabled, read, change, checkpoint, overview };
