"use strict";

// These counters commit with the product checkpoint. A retry cannot advance
// progress without committing its corresponding catalogue changes.
function inspect(job, item, evidence) {
  if (job.inspectedProducts == null) return; // No measurements on a legacy job.
  if (!evidence) {
    job.inspectionErrors++;
    return;
  }
  job.inspectedProducts++;
  job.inspectedVariants += Array.isArray(item.variants) ? item.variants.length : 1;
}

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const iso = value => value && Number.isFinite(+new Date(value))
  ? new Date(value).toISOString() : null;

function phase(job, paused, errors, now) {
  if (paused || job?.status === "paused") return "paused";
  if (!job) return "idle";
  if (job.active) {
    if (job.status === "running")
      return !job.leaseUntil || +new Date(job.leaseUntil) <= now ? "interrupted" : "running";
    if (job.due && now - new Date(job.due) >= 60000) return "interrupted";
    if (job.attempts || job.status === "partial" || job.scanError) return "retrying";
    // Between stages a worker yields the lease while keeping the same scan.
    return job.scanStartedAt ? "running" : "queued";
  }
  if (job.status === "cancelled") return "interrupted";
  if (job.status === "partial" || job.discoverySkipped) return "partial";
  if (job.scanError || !["completed", "needs-review"].includes(job.status)) return "failed";
  if (errors) return job.inspectedProducts ? "partial" : "failed";
  if (job.notModified) return "unchanged";
  if (job.mode !== "retry" && count(job.expected) !== null && job.expected !== job.discovered)
    return "partial";
  // A needs-review status can mean all inspections completed but the source
  // did not declare any MRPs. This is a business hold, not a failed scan.
  if (!job.inspectedProducts && !job.discovered && job.expected !== 0 && job.mode !== "retry")
    return "partial";
  return "completed";
}

function snapshot(source, job, at = new Date()) {
  const errors = job ? (job.failed || 0) + (job.inspectionErrors || 0) + (job.discoverySkipped || 0) : null;
  const state = phase(job, source.paused, errors, +at);
  const complete = state === "completed";
  const inspectedProducts = count(job?.inspectedProducts);
  const inspectedVariants = count(job?.inspectedVariants);
  const startedAt = inspectedProducts != null ? iso(job.scanStartedAt) : null;
  const finishedAt = iso(job?.scanFinishedAt);
  const end = job?.active ? +at : finishedAt ? Date.parse(finishedAt) : null;
  const start = startedAt && Date.parse(startedAt);
  const elapsedMs = start != null && end != null && end >= start ? end - start : null;
  const productsPerMinute = elapsedMs && inspectedProducts
    ? Math.round(600000 * inspectedProducts / elapsedMs) / 10 : null;
  // Supplier totals may include skipped sitemap pages and out-of-scope rows.
  // Never divide a subset's count by the whole inventory.
  const knownTotal = count(job?.expected);
  const inScope = !job?.outOfScope && !job?.activeOnly && !job?.remaining &&
    job?.mode !== "retry" && job?.mode !== "prepare";
  const known = !errors && inspectedProducts != null && knownTotal != null &&
    knownTotal >= inspectedProducts;
  const expectedProducts = !inScope ? null : complete && job.discovered === inspectedProducts
    ? inspectedProducts : known ? knownTotal : null;
  const etaSeconds = state === "running" && expectedProducts > inspectedProducts &&
    inspectedProducts >= 5 && elapsedMs >= 1000
    ? Math.ceil(elapsedMs * (expectedProducts - inspectedProducts) / inspectedProducts / 1000) : null;
  return {
    id: job?._id ? String(job._id) : null, mode: job?.mode || null,
    active: !!job?.active, state, complete, inspectedProducts, inspectedVariants,
    expectedProducts, errors: state === "failed" && !errors && job.scanError ? 1 : errors,
    activatedProducts: count(job?.activatedProducts),
    activatedVariants: inspectedProducts != null ? count(job.activatedVariants) : null,
    startedAt, finishedAt, lastSuccess: iso(source.lastStockSync),
    nextRun: source.paused ? null : iso(job?.active ? job.due > at ? job.due : null : source.nextRun),
    asOf: at.toISOString(), elapsedMs, productsPerMinute, etaSeconds,
  };
}

module.exports = { inspect, snapshot };
