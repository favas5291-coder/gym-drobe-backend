"use strict";

const { Job, Listing, Batch } = require("../../models/PartnerImport");
const { hundredths } = require("./pricing");

function threshold(key, fallback, min, max) {
  const n = Number(process.env["PARTNER_GUARD_" + key]);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}
const whole = job => ["sync", "import"].includes(job.mode) &&
  !job.existingOnly && !job.remaining && !job.activeOnly && !job.verifyScope;
const options = row => Array.isArray(row?.variants) ? row.variants : [row];
const scalar = value => typeof value === "string" || Number.isSafeInteger(value);
const key = v => scalar(v.id) ? "id:" + v.id : scalar(v.sku) ? "sku:" + v.sku : JSON.stringify([v.size, v.color]);
function amount(value) {
  try { return hundredths(value, "amount", 1e10); } catch { return null; }
}
const sold = v => v.stock === 0 || v.stock === "0" || v.availability === false || v.availability === "out_of_stock";
const available = v => !sold(v) && ((scalar(v.stock) && Number(v.stock) > 0) || v.availability === true);

// An isolated, validated discontinuation remains authoritative. Currency
// changes and price scale mistakes are dangerous even for one exact SKU.
function compare(row, prior, currency) {
  if (!row || row.discontinued || row.unsupported) return {};
  const previous = new Map(options(prior).filter(Boolean).map(v => [key(v), v]));
  const current = options(row).filter(Boolean);
  let matched = 0, repriced = 0, becameZero = 0;
  const ratio = threshold("PRICE_FACTOR", 4, 2, 100);
  for (const v of current) {
    if (v.currency && v.currency !== "INR" || row.currency && row.currency !== "INR" ||
        (currency && currency !== "INR")) return { issue: "Currency changed. Check the India catalogue." };
    const old = previous.get(key(v));
    if (!old) continue;
    matched++;
    if (sold(v) && available(old)) becameZero++;
    const before = amount(old.sourcePrice ?? prior.sourcePrice);
    const after = amount(v.sourcePrice ?? row.sourcePrice);
    if (!before) continue;
    if (!after) return { issue: "Source price missing or invalid. Check the price column." };
    if (Math.max(before, after) >= Math.min(before, after) * ratio)
      return { issue: "Unusual price scale. Check units and price columns." };
    if (Math.abs(after - before) * 4 >= before) repriced++;
  }
  if (previous.size && current.length && !matched && Array.isArray(prior?.variants) &&
      prior.variants.every(v => v?.id != null) && current.every(v => v.id == null))
    return { issue: "Variant identifiers disappeared. Check the column mapping." };
  return { matched, repriced, becameZero, allZero: current.length > 0 && current.every(sold) };
}

function inspect(rows, previous, currency, scopeIssue) {
  const min = threshold("SAMPLE", 5, 3, 100);
  const checks = rows.map(row => compare(row, scalar(row?.id) && previous.get(String(row.id)), currency));
  const common = checks.filter(check => check.matched);
  const stock = common.filter(check => check.allZero && check.becameZero);
  const price = common.filter(check => check.repriced * 2 >= check.matched);
  const fraction = threshold("FRACTION", 0.8, 0.5, 1);
  const unusual = items => items.length >= min && items.length >= common.length * fraction;
  const stockJump = unusual(stock), priceJump = unusual(price);
  return checks.map(c => c.issue || scopeIssue ||
    (stockJump && c.allZero && c.becameZero ? "Stock dropped to zero across this range. Reconcile inventory." :
      priceJump && c.repriced ? "Widespread price change. Confirm price columns." : null));
}

// Group signals are computed once *before* splitting a page for transactions.
// A bad row or retry cannot turn a mass anomaly into approved single writes.
async function preflight(source, job, data) {
  if (job.mode === "prepare" || job.existingOnly || data.notModified) return;
  const full = whole(job) && !data.rechecking;
  const market = source.currency || "INR";
  const scope = [source.configurationRevision || 0, source.platform, market].join("|");
  const rows = data.rows;
  let previousCount = job.difference?.previousCount;
  if (full && !job.page) {
    const prior = await Job.findOne({ connection: source._id, "difference.scope": scope,
      "difference.complete": true, _id: { $ne: job._id } })
      .sort({ _id: -1 }).select("discovered").lean();
    previousCount = prior?.discovered ?? null;
  }
  const count = Number.isSafeInteger(data.total) ? data.total :
    !data.next ? (job.discovered || 0) + rows.length : null;
  const min = threshold("SAMPLE", 5, 3, 100);
  const shrink = threshold("SHRINK", 0.5, 0.25, 0.95);
  let issue = job.difference?.scopeIssue || null;
  if (full && previousCount >= min && count != null && count <= previousCount * (1 - shrink))
    issue = "Catalogue size dropped sharply. Check scope and pagination.";
  const ids = rows.filter(row => scalar(row?.id)).map(row => String(row.id));
  const unique = [...new Set(ids)];
  if (ids.length >= min && unique.length <= ids.length * 0.5)
    issue = "Excessive duplicate identifiers. Check the catalogue mapping.";
  const previous = new Map();
  if (!issue && unique.length >= min) {
    // Query only the numeric facts used by the cross-product detector.
    const fields = ["id", "sku", "sourcePrice", "availability", "stock", "size", "color"];
    const select = fields.flatMap(f => ["source." + f, "source.variants." + f]);
    const saved = await Listing.find({ connection: source._id, externalId: { $in: unique } })
      .select(["externalId", ...select].join(" ")).lean();
    for (const row of saved) if (row.source) previous.set(row.externalId, row.source);
  }
  const sample = full && !job.page && previousCount == null && rows.length
    ? previewSample(rows, source) : null;
  data.guard = { scope, previousCount, issue, sample, full,
    reasons: inspect(rows, previous, market, issue) };
}

// Exercise normalization on a private sample before the first import. Do
// not infer eligibility or apply a margin, price or publication exception.
// Report failures independently. Every row still goes through full validation.
function previewSample(rows, source) {
  const sample = rows.slice(0, 5);
  let valid = 0;
  for (const row of sample) {
    try {
      require("./batch").indexRows([row], source.origin);
      require("./product").normalized(row, source);
      valid++;
    } catch { /* Isolate the invalid row in normal item processing. */ }
  }
  return { inspected: sample.length, valid };
}

function init(job, guard) {
  if (!guard) return;
  job.difference = {
    added: 0, changed: 0, unchanged: 0, held: 0, absent: null, ...job.difference,
    scope: guard.scope, previousCount: guard.previousCount, scopeIssue: guard.issue,
    full: guard.full && job.difference?.full !== false,
    ...(guard.sample ? { sample: guard.sample } : {}),
  };
  job.markModified("difference");
}
function quarantine(job, batch, entry, row, guard, position, source) {
  if (!guard) return false;
  const issue = guard.reasons[position] || compare(row, entry.listing?.source, source.currency).issue;
  if (!issue) return false;
  job.review++;
  job.discovered++;
  if (!job.issues.includes(issue)) job.issues = [...job.issues.slice(-19), issue];
  job.difference.held++;
  batch.held = (batch.held || 0) + 1;
  // Keep bounded, grouped diagnostics even during a catalogue-wide failure.
  const groups = job.difference.groups ??= [];
  let group = groups.find(g => g.reason === issue);
  if (!group) {
    group = { reason: issue, count: 0, examples: [] };
    groups.push(group);
    batch.events.push({ connection: source._id, job: job._id, listing: entry.listing?._id,
      type: "import-quarantine", message: issue });
  }
  group.count++;
  if (entry.listing?._id && group.examples.length < 5) group.examples.push(String(entry.listing._id));
  return true;
}

async function record(source, job, batch, events, session) {
  const changed = events.filter(e => ["imported", "updated"].includes(e.type));
  const added = changed.filter(e => e.type === "imported").length;
  const held = batch.held || 0;
  const totals = { added, changed: changed.length - added, held,
    unchanged: Math.max(0, batch.pending.length - changed.length) };
  if (job.difference) {
    for (const field of ["added", "changed", "unchanged"]) job.difference[field] += totals[field];
    job.markModified("difference");
  }
  if (changed.length) await Batch.create([{
    ...totals, connection: source._id, job: job._id, mode: job.mode,
    at: new Date(), revision: source.configurationRevision, events: changed.map(event => event._id),
  }], { session });
}

async function summary(source, job, partial, session) {
  if (!job.difference) return {};
  const complete = job.difference.full && !partial && !job.failed && !job.notModified && !job.outOfScope && job.discovered > 0;
  // An absence is only attributable to a comparable completed traversal.
  // It never authorises a removal. Count identities, not net catalogue growth.
  const absent = complete && job.difference.previousCount != null && source.importNew
    ? await Listing.countDocuments({ connection: source._id, source: { $exists: true },
        discontinued: { $ne: true }, lastSeen: { $ne: job._id } }).session(session)
    : null;
  return { difference: { ...job.difference, complete, absent } };
}
module.exports = { compare, inspect, preflight, init, quarantine, record, summary };
