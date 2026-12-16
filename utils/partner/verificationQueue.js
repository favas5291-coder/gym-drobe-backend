"use strict";

const mongoose = require("mongoose");
const { randomUUID } = require("node:crypto");
const { Job, Connection, Listing, Failure, PreviewFailure, Audit } = require("../../models/PartnerImport");
const feed = require("./mrpFeed");
const { current } = require("./mrp");
const { wake } = require("./queueWake");

function classify(error) {
  const text = String(error.message || "");
  if (error.code === "SOURCE_CHANGED") return "changed";
  if (error.code === "MRP_SOURCE") return "mrp-source";
  if (error.code === "POLICY_DELAY") return "unreachable";
  if (error.code === "POLICY_UNKNOWN" || /Cannot confirm website crawl permission/i.test(text)) return "policy-unknown";
  if (error.code === "SIGN_IN" || error.httpStatus === 401) return "credentials";
  if (error.code === "BAD_CATALOGUE") return "no-catalogue";
  if (error.code === "HOMEPAGE" || error.html && error.httpStatus === 200) return "homepage";
  if (error.code === "ROBOTS_DENIED" || [401, 403].includes(error.httpStatus) ||
      /robots|permission|denied|forbidden|credentials|authentication|unauthori[sz]ed/i.test(text))
    return "needs-access";
  if (error.retryAfterMs || [408, 429].includes(error.httpStatus) || error.httpStatus >= 500 ||
      /timed? ?out|temporar|unreachable|network|ECONN|EAI_AGAIN|ENOTFOUND|fetch failed/i.test(text))
    return "unreachable";
  if (/no (?:structured )?products|empty (?:feed|catalogue)/i.test(text)) return "empty";
  if (/no supported catalogue|unsupported partner|unrecognized|authori[sz]ed feed|partner feed|no .*sitemap|catalogue connection/i.test(text))
    return "no-catalogue";
  return "partial";
}

const stopped = issue => ["empty", "no-catalogue", "needs-access", "credentials", "policy-unknown", "homepage"].includes(issue);
const retryFilter = (source, preview) => ({
  connection: source._id, open: true,
  ...(preview ? { revision: source.configurationRevision } : {}),
});

async function describe(source, latest) {
  // A retry cannot start during another job. Keep active progress polling
  // constant-cost and count current failures once the lease is released.
  const [failures, privateFailures] = latest?.active || source.verificationRequest?.after ? [0, 0] : await Promise.all([
    Failure.countDocuments(retryFilter(source, false)),
    PreviewFailure.countDocuments(retryFilter(source, true)),
  ]);
  const saved = source.lastGoodVerification;
  return {
    pending: !!(source.verificationRequest?.after || latest?.active && latest.mode === "prepare"),
    stage: latest?.stage || (!source.platform ? "detection" : latest?.mode === "prepare" ? "verification" : "import"),
    issue: latest?.issue === "needs-access" && /Cannot confirm website crawl permission/.test(latest.scanError||"")
      ? "policy-unknown" : latest?.issue || (latest?.scanError ? classify({ message: latest.scanError }) : null),
    lastGood: saved?.at ? saved : null,
    retryable: failures + privateFailures,
  };
}

function createJob(source, actor, session, mode = "prepare", verifyScope = "catalogue") {
  return Job.create([{
    connection: source._id, mode, verifyScope, observedRevision: source.configurationRevision,
    stage: !source.platform ? "detection" : verifyScope === "failed" ? "retry" : "verification",
    active: true, status: "queued", due: new Date(), createdBy: actor,
  }], { session }).then(([job]) => job);
}

// Register both the proposed settings and their durable follow-up under the
// same configuration revision. An out-of-date tab cannot replace a live feed.
async function request(body, actor, bad, action) {
  const { source: id, revision, automation } = body || {};
  if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id) ||
      !(action === "prepare" && revision == null) && (!Number.isSafeInteger(revision) || revision < 0) ||
      Object.keys(body).some(k => !["source", "revision"].includes(k) && !(action === "verify" && k === "automation")))
    throw bad("Select a saved connection and refresh its settings.");
  async function schedule(session) {
    const c = await Connection.findById(id).session(session);
    if (!c || revision != null && c.configurationRevision !== revision)
      throw bad("Refresh this connection and retry.");
    if (c.paused) throw bad("Resume this connection before checking its catalogue.");
    const active = await Job.findOne({ connection: id, active: true })
      .select("mode verifyScope observedRevision").session(session);
    const retry = action === "retry";
    if (active && active.observedRevision != null && active.observedRevision !== c.configurationRevision)
      throw bad("Refresh the changed connection and retry.");
    if (retry && (active || c.verificationRequest?.after)) {
      if (active?.verifyScope !== "failed") throw bad("Finish the current scan before retrying failed items.");
      return { job: active._id, joined: true, followUp: false };
    }
    if (!retry && (active?.mode === "prepare" && active.verifyScope !== "failed" || c.verificationRequest?.after)) {
      if (automation && (automation.mode !== "auto" || c.mrpDraft?.mode !== "auto"))
        throw bad("A different MRP source is being checked. Finish that check first.");
      return { job: active?._id || c.verificationRequest.after, joined: true, followUp: !!c.verificationRequest?.after };
    }
    let job = active;
    if (retry) {
      const live = await Failure.exists(retryFilter(c, false)).session(session);
      if (!live && !await PreviewFailure.exists(retryFilter(c, true)).session(session))
        throw bad("There are no failed items to retry.");
      job = await createJob(c, actor, session, live ? "retry" : "prepare", "failed");
    } else {
      let next;
      try {
        next = automation ? feed.policy(automation, c, actor) :
          c.mrpDraft || c.mrpPolicy || feed.policy({ mode: "auto" }, c, actor);
      } catch (error) {
        throw bad(error.message);
      }
      if (automation && next.mode !== "auto" && !current(next)) throw bad("Renew approval for this MRP source.");
      if (!automation && !c.mrpDraft) next = { ...next, id: randomUUID() };
      const update = { mrpDraft: { ...next, check: "pending" } };
      if (active) update.verificationRequest = { after: active._id, revision: c.configurationRevision, actor };
      else job = await createJob(c, actor, session);
      const saved = await Connection.updateOne({ _id: id, configurationRevision: c.configurationRevision,
        paused: { $ne: true } }, { $set: update }, { session });
      if (!saved.matchedCount) throw bad("Refresh this connection and retry.");
    }
    await Audit.create([{
      connection: id, actor, job: job._id, type: retry ? "retry-failed" : "mrp-verification",
      message: retry ? "Retry failed source identities." : active ?
        "Verify the private catalogue after the current job." : "Connect and verify the private catalogue.",
    }], { session });
    return { job: job._id, joined: !!active, followUp: !!active };
  }
  let result;
  try {
    result = await mongoose.connection.transaction(schedule);
  } catch (error) {
    // The unique partial index arbitrates simultaneous clicks on two servers.
    if (error.code !== 11000) throw error;
    result = await mongoose.connection.transaction(schedule);
  }
  wake("inventory");
  return { ...result, scheduled: true };
}

// A crash between the import's final commit and creating the preview is safe.
// Every inventory worker can drain this queue. There is no network I/O here.
let nextRecovery = 0;
async function resume() {
  if (Connection.db?.readyState !== 1) return;
  if (Date.now() >= nextRecovery) {
    nextRecovery = Date.now() + 300000;
    await recoverLegacy();
  }
  const [row] = await Connection.aggregate([
    { $match: { "verificationRequest.after": { $type: "objectId" }, paused: { $ne: true } } },
    { $project: { verificationRequest: 1 } },
    { $lookup: { from: Job.collection.name, localField: "_id", foreignField: "connection",
      pipeline: [{ $match: { active: true } }, { $project: { _id: 1 } }], as: "busy" } },
    { $match: { "busy.0": { $exists: false } } }, { $limit: 1 },
  ]);
  if (!row) return;
  try {
    await mongoose.connection.transaction(async session => {
      const c = await Connection.findOneAndUpdate({
        _id: row._id, "verificationRequest.after": row.verificationRequest.after, paused: { $ne: true },
      }, { $unset: { verificationRequest: 1 } }, { session, returnDocument: "before" });
      if (!c) return;
      const { after, revision, actor } = c.verificationRequest;
      const prior = await Job.findById(after).select("issue status active").session(session);
      if (revision !== c.configurationRevision || !prior || prior.status === "cancelled" ||
          stopped(prior.issue) || prior.issue === "unreachable" || prior.issue === "changed") {
        if (c.mrpDraft?.check === "pending")
          await Connection.updateOne({ _id: c._id }, { $set: { "mrpDraft.check": "failed" } }, { session });
        return;
      }
      const job = await createJob(c, actor, session);
      await Audit.create([{ job: job._id, actor, connection: c._id, type: "verification-resumed",
        message: "The private verification resumed after catalogue import.", after: { predecessor: after } }], { session });
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}

// Older prepare jobs failed before saving observedRevision. A missing revision
// can only be inferred on a never-edited (revision zero) connection. A recent
// authenticated verification audit is required even for automatic drafts.
const legacy = "Connect the brand before verifying prices.";
async function recoverLegacy(now = new Date()) {
  const since = new Date(now.getTime() - 86400000);
  const failed = {
    mode: "prepare", active: false, status: "needs-review", recoveredBy: null,
    scanFinishedAt: { $gte: since, $lte: now }, scanError: { $in: [null, "", legacy] },
    issue: null, staged: null, attempts: { $lte: 1 },
  };
  const candidates = await Job.find(failed).select("connection").sort({ scanFinishedAt: -1 }).limit(30).lean();
  for (const row of candidates) {
    try {
      await mongoose.connection.transaction(async session => {
        const connection = row.connection;
        const latest = await Job.findOne({ connection }).sort({ _id: -1 }).session(session);
        if (!latest?._id.equals(row._id) || !latest.createdBy || latest.active || latest.recoveredBy ||
            !await Job.exists({ ...failed, _id: row._id }).session(session)) return;
        const filter = {
          _id: connection, platform: { $in: [null, ""] }, paused: { $ne: true },
          configurationRevision: latest.observedRevision ?? 0, configuredBy: { $type: "objectId" },
          "verificationRequest.after": null, "mrpDraft.check": { $in: ["pending", "failed"] },
          lastError: latest.scanError === legacy ? { $in: [null, "", legacy] } : legacy,
        };
        const c = await Connection.findOne(filter).session(session);
        if (!c || c.mrpDraft.mode !== "auto" && !current(c.mrpDraft)) return;
        if (!await Audit.exists({ connection, job: row._id, type: "mrp-verification", actor: latest.createdBy,
          createdAt: { $gte: since } }).session(session)) return;
        if (await Job.exists({ connection, active: true }).session(session) ||
            await Listing.exists({ connection, $or: [{ publicationHold: true }, { "overrides.unpublish": true }] }).session(session) ||
            !await require("../../models/Supplier").exists({ _id: c.supplier, status: "active" }).session(session)) return;
        const saved = await Connection.updateOne(filter, { $set: { "mrpDraft.check": "pending" } }, { session });
        if (!saved.matchedCount) return;
        const job = await createJob(c, latest.createdBy, session);
        latest.recoveredBy = job._id;
        await latest.save({ session });
        await Audit.create([{ connection, actor: latest.createdBy, job: job._id, type: "verification-recovery",
          message: "Retry the interrupted private catalogue detection once.", after: { predecessor: row._id } }], { session });
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
}

module.exports = { request, resume, describe, classify, stopped, retryFilter, recoverLegacy };
