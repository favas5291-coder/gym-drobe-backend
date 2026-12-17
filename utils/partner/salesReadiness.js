"use strict";
const mrp = require("./mrp");
const { orderable, stockAt, tuple } = require("./variantLedger");

// Count selections on the applied storefront snapshot. A supplier may
// report stock for a different size, or for an allowance already reserved.
function saleOptions(p) {
  if (!Array.isArray(p.variantPrices) || !p.variantPrices.length) return null;
  const allowances = new Map((p.availabilityOptions || []).map(v => [tuple(v), v]));
  const options = new Set();
  for (const price of p.variantPrices) {
    if (!Number.isSafeInteger(price.customerUnitAmount) || price.customerUnitAmount <= 0) continue;
    const key = tuple(price);
    const slot = allowances.get(key);
    if (slot ? slot.available === true && slot.remaining === 1 : stockAt(p, price) > 0)
      options.add(key);
  }
  return options.size || null;
}

// IST has no daylight-saving transitions. Calendar week starts on Monday.
function periods(at) {
  const offset = 330 * 60000;
  const local = new Date(+at + offset);
  const day = local.setUTCHours(0, 0, 0, 0) - offset;
  return {
    today: new Date(day),
    week: new Date(day - ((local.getUTCDay() + 6) % 7) * 86400000),
    month: new Date(local.setUTCDate(1) - offset),
  };
}
async function recoveries(Audit, connection, asOf) {
  const starts = periods(asOf);
  try {
    const [counts] = await Audit.aggregate([
      { $match: { connection, type: "purchase-recovered", listing: { $ne: null },
        createdAt: { $gte: new Date(Math.min(+starts.week, +starts.month)), $lte: asOf } } },
      { $group: { _id: "$listing", last: { $max: "$createdAt" } } },
      { $group: { _id: null, ...Object.fromEntries(Object.entries(starts).map(([name, date]) =>
        [name, { $sum: { $cond: [{ $gte: ["$last", date] }, 1, 0] } }])) } },
      { $project: { _id: 0 } },
    ]).option({ maxTimeMS: 2500 });
    return counts || { today: 0, week: 0, month: 0 };
  } catch {
    // An unavailable event store must not report zero or block publication.
    return null;
  }
}

function start(source, asOf = new Date()) {
  const next = !source.paused && source.nextRun && new Date(source.nextRun);
  const summary = {
    asOf: asOf.toISOString(), visible: 0, shoppable: 0, paused: 0,
    inStockRestricted: 0, soldOut: 0, missingProducts: 0, missingVariants: 0,
    comparisonCandidates: 0, stockedMissing: 0,
    verifiedVariants: 0, totalVariants: 0, shoppableVariants: 0,
    pageOutcomes: { missing: 0, failed: 0, evidence: 0, conflict: 0, unrecorded: 0 },
    autoRelease: !source.paused && !source.awaitingPublication &&
      source.autoPublish === true && source.releaseWhenReady === true,
    nextCheck: next > asOf ? next.toISOString() : null,
  };
  const reasons = new Map();
  function add(row, applied) {
    if (row.discontinued) return;
    // Only persisted observations and the applied policy. Neither the private
    // prepare snapshot nor a proposed price list can make a customer eligible.
    const raw = row.source;
    const p = row.product;
    const issues = new Set();
    const outcome = raw?.pageMrp?.outcome;
    summary.pageOutcomes[Object.hasOwn(summary.pageOutcomes, outcome) ? outcome : "unrecorded"]++;
    const total = Array.isArray(raw?.variants) ? raw.variants.length : raw ? 1 : 0;
    let verified = 0;
    if (total) {
      if (applied) {
        verified = applied.verified;
        if (summary.comparisonCandidates !== null) {
          summary.comparisonCandidates = Number.isInteger(applied.comparisonCandidates)
            ? summary.comparisonCandidates + applied.comparisonCandidates : null;
          summary.stockedMissing = Number.isInteger(applied.stockedMissing)
            ? summary.stockedMissing + applied.stockedMissing : null;
        }
        if (applied.needsReview) issues.add("Check conflicting or invalid price evidence");
      } else {
        try {
          summary.comparisonCandidates = summary.stockedMissing = null;
          const item = mrp.resolve(raw, source, +asOf);
          verified = (item.variants || [item]).filter(v => v.mrp > 0).length;
        } catch {
          issues.add("Check conflicting or invalid price evidence");
        }
      }
      summary.totalVariants += total;
      summary.verifiedVariants += verified;
      if (verified < total && source.mrpRequired && !mrp.exempt(source, raw, +asOf)) {
        summary.missingProducts++;
        summary.missingVariants += total - verified;
        issues.add("Verified MRP needed");
      }
    } else issues.add("Missing product details");
    const linked = p && !p.partnerArchived && p.partnerListing != null &&
      String(p.partnerListing) === String(row._id);
    const active = linked && p.isActive === true && !p.catalogueOnly;
    const preview = linked && p.isActive === false && p.catalogueOnly === true;
    if (active || preview) {
      summary.visible++;
      if (active && orderable(p) && (!applied || applied.shoppable > 0)) {
        summary.shoppable++;
        const count = applied ? applied.shoppable : saleOptions(p);
        summary.shoppableVariants = count === null || summary.shoppableVariants === null
          ? null : summary.shoppableVariants + count;
      } else if (active && p.stockStatus === "out-of-stock") summary.soldOut++;
      else {
        summary.paused++;
        if (["in", "partial"].includes(row.inventory?.state)) summary.inStockRestricted++;
      }
    }
    if (outcome === "conflict") issues.add("Official prices disagree");
    if (row.verificationError || row.problem === "Stock verification pending.")
      issues.add("Stock check needed");
    if (row.mediaHealth?.broken) issues.add("Product photo needs review");
    if (row.publicationState === "excluded" || row.publicationState === "protected" ||
        row.overrides?.unpublish) issues.add("Protected publication decision");
    else if (row.publicationState === "approval" || row.publicationHold)
      issues.add("Publication approval needed");
    if (row.problem && /dispatch|quantity feed|supplier account|inventory feed|delivery is unavailable/i.test(row.problem))
      issues.add("Supplier or delivery setup");
    if (!issues.size && (!active || (p.stockStatus !== "out-of-stock" &&
        (!orderable(p) || applied?.shoppable === 0))))
      issues.add("Review listing and approval settings");
    for (const issue of issues) reasons.set(issue, (reasons.get(issue) || 0) + 1);
  }
  async function report(Audit) {
    return {
      ...summary,
      reasons: [...reasons].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
      recovered: await recoveries(Audit, source._id, asOf),
    };
  }
  return { add, report };
}
module.exports = { start, periods, saleOptions };
