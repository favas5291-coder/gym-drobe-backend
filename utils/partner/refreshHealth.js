"use strict";

const { Job } = require("../../models/PartnerImport");

// One active job per connection. Never fetch the staged catalogue, cursor,
// error messages or lease token for a health check.
async function activeJobs() {
  const rows = await Job.find({ active: true })
    .select("connection status mode remaining activeOnly existingOnly attempts page observedAt due leaseUntil updatedAt")
    .maxTimeMS(5000).lean();
  return new Map(rows.map(job => [String(job.connection), job]));
}

function delayReason(source, job, overdue, now) {
  const running = job?.status === "running";
  const queued = ["queued", "partial"].includes(job?.status);
  if (running || queued) {
    const deadline = running ? job.leaseUntil : job.due;
    if (deadline ? now - deadline > (running ? 60000 : 90000) : now - job.updatedAt > 300000)
      return "stalled";
  }
  if (!overdue && !source.failures && !source.lastError) return null;
  if (job?.attempts || job?.status === "partial") return "retrying";

  // A lease renewal timestamps the document even if no data was read.
  // Only a fresh staged page in a full scan demonstrates recent progress.
  // The last complete refresh remains overdue until the worker commits it.
  if (job?.page > 0 && !job.remaining && !job.activeOnly && !job.existingOnly &&
      ["sync", "import", "publish"].includes(job.mode) &&
      ((running && job.leaseUntil > now) || (queued && job.due)) &&
      job.observedAt && job.observedAt <= now && now - job.observedAt <= 180000)
    return "scanning";
  if (source.failures || source.lastError) return "failed";
  if (!job && source.awaitingPublication && source.nextRun > now) return "scheduled";
  return "overdue";
}

module.exports = { activeJobs, delayReason };
