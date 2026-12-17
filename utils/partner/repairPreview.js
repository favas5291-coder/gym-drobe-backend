"use strict";

const { report, hasINR } = require("./evidenceLog");
const { plain } = require("./product");
const { observation } = require("./storeVisibility");
const { tuple, stockAt, orderable, reconcileStock, identities } = require("./variantLedger");
const { canSplit, verifiedOptions } = require("./verifiedOptions");
const { hundredths } = require("./pricing");
const publication = require("./publication");

function rupees(value) {
  try {
    return hundredths(value, "price", 1e10) / 100 || null;
  } catch {
    return null;
  }
}

// Resolve evidence under the proposed settings. A raw supplier number, an
// ambiguous option, or an unsuccessful verification never counts as proof.
function evidence(row, raw, target, variants) {
  const { options } = report({
    ...row, source: raw, lastVerified: row.prepared?.at || row.lastVerified,
  }, target);
  const confirmedINR = hasINR(target, raw);
  variants.forEach((variant, i) => {
    const item = raw.variants?.[i] || raw;
    const proof = options[i];
    const stock = observation(item);
    const inr = confirmedINR && [raw, item].every(v =>
      [v.currency, v.currencyCode, v.currency_code, v.priceCurrency, v.price_currency]
        .every(code => code == null || code === "INR"));
    Object.assign(variant, {
      source: inr ? rupees(item.sourcePrice ?? raw.sourcePrice) : null,
      mrp: proof.verifiedMRPPaise == null ? null : proof.verifiedMRPPaise / 100,
      mrpMethod: proof.evidenceType,
      verificationStatus: proof.verificationStatus,
      evidenceAt: proof.verifiedAt,
      evidenceUntil: proof.expiresAt,
      evidenceURL: proof.evidenceURL,
      lastCheckedAt: proof.lastCheckedAt,
      compareAt: inr ? rupees(item.compareAtPrice ?? item.compare_at_price) : null,
      comparisonPrice: null,
      comparisonBasis: null,
      availability: stock === "available" ? true : stock === "sold" ? false : null,
      quantity: item.stock ?? null,
    });
  });
}

// Keep the basis of the actual offer with its own option. Only a verified
// ceiling may supply the fallback discount used on the product page.
function price(variant, field) {
  const paid = field.customerUnitAmount;
  variant.option = [field.color, field.size].filter(Boolean).join(" ");
  if (!Number.isSafeInteger(paid) || paid <= 0) return;
  variant.price = paid / 100;
  const deal = field.comparison;
  if (deal && deal.reference > paid && deal.reference - deal.savings === paid) {
    variant.comparisonPrice = deal.reference / 100;
    variant.comparisonBasis = variant.compareAt === variant.comparisonPrice ? "compare_at" : "regular";
    variant.discount = deal.percent;
  } else if (field.mrpUnitAmount > paid && variant.mrp === field.mrpUnitAmount / 100) {
    variant.comparisonPrice = variant.mrp;
    variant.comparisonBasis = "mrp";
    variant.discount = Math.floor((field.mrpUnitAmount - paid) * 100 / field.mrpUnitAmount);
  }
}

// A first publication, held listing or counted ledger is never split by a
// repair preview. Require the previously approved policy as well as the
// proposed settings. The worker still verifies again before committing.
function maySplit(row, result, source, target, supplier) {
  return Boolean(!result.issues.length && (result.published || result.catalogueOnly) &&
    !supplier?.marketplaceAccount && !row.publicationHold && row.overrides?.price == null &&
    ["published", "blocked"].includes(row.publicationState) &&
    canSplit(source) && canSplit(target) &&
    publication.decide(row, row.product, target, { mode: "publish" }, "").active);
}

function coveredSubset(row, raw, target, fields) {
  reconcileStock(fields, row.applied?.sourceStock, row.product, {
    prior: row.source, identities: identities(raw), statusSales: row.applied?.statusSales,
  });
  return verifiedOptions(fields, target, raw, row.product);
}

const statusReason = {
  missing: "Verified MRP needed", expired: "MRP evidence expired",
  conflict: "Conflicting official prices", "check failed": "MRP check failed",
  review: "Check price evidence and product identity",
};

// Read-only status of the applied store. Never use preview stock or prices
// to assert that a customer can buy an unpublished or newly proposed option.
function liveStatus(row, raw, result, applied, ready, failed) {
  const product = row.product;
  const saved = row.source;
  const base = [];
  if (applied.paused) base.push("Brand sync paused");
  if (!ready) base.push("Supplier dispatch not ready");
  if (applied.awaitingPublication || row.publicationState === "approval" || row.publicationHold)
    base.push("Publication approval needed");
  if (result.protected || result.excluded || row.discontinued) base.push("Publication protected");
  if (row.mediaHealth?.broken) base.push("Product photo needs review");
  if (row.verificationError || failed) base.push("Source verification failed");
  if (!saved?.inventoryUrl) base.push("Inventory endpoint needed");
  if (saved?.deliveryAvailable === false || product?.delivery?.available === false)
    base.push("Delivery unavailable");
  if (saved?.publicationRestricted || saved?.discontinued) base.push("Product restricted at source");
  if (row.problem && !(result.catalogueOnly && /verified MRP is missing/i.test(row.problem)))
    base.push(plain(row.problem, 200));
  if (applied.mrpPolicy?.mode === "feed" && (applied.lastError || !applied.mrpBook))
    base.push("Supplier price feed unavailable");

  const store = new Map((product?.variantPrices || []).map(v => [tuple(v), v]));
  const slots = new Map((product?.availabilityOptions || []).map(v => [tuple(v), v]));
  const actual = saved ? report(row, applied).options : [];
  const key = v => JSON.stringify([String(v.id ?? ""), plain(v.sku), plain(v.size, 50), plain(v.color, 80)]);
  const states = new Map();
  const open = orderable(product);
  const activeOptions = saved?.variants || (saved ? [saved] : []);
  const checked = new Set();
  let comparisonCandidates = 0, stockedMissing = 0;
  for (const [i, option] of activeOptions.entries()) {
    const reasons = new Set(base);
    const proof = actual[i];
    const label = { size: plain(option.size, 50), color: plain(option.color, 80) };
    const id = tuple(label);
    const field = store.get(id);
    const slot = slots.get(id);
    const stock = observation(option);
    if (applied.mrpRequired && proof.verificationStatus === "missing") {
      if (stock === "available") stockedMissing++;
      const comparison = rupees(option.compareAtPrice ?? option.compare_at_price);
      if (comparison && comparison > 0) comparisonCandidates++;
    }
    if (stock === "sold") reasons.add("Sold out at brand");
    else if (stock !== "available") reasons.add(stock === "unknown" ? "Stock unknown" : "Deferred stock");
    if (option.deliveryAvailable === false || option.publicationRestricted || option.discontinued)
      reasons.add("Option restricted at source");
    if (applied.mrpRequired && statusReason[proof.verificationStatus])
      reasons.add(statusReason[proof.verificationStatus]);
    const paid = field?.customerUnitAmount;
    if (proof.verifiedMRPPaise && paid > proof.verifiedMRPPaise)
      reasons.add("Selling price exceeds MRP");
    if (result.published) {
      if (!Number.isSafeInteger(paid) || paid <= 0) reasons.add("No published option price");
      if (slot && slot.available && slot.remaining === 0) reasons.add("One-unit allowance reserved");
      else if (stock === "available" && (slot ? !slot.available || slot.remaining !== 1 :
        stockAt(product, label) <= 0)) reasons.add("No sellable stock on GymDrobe");
      if (!open && !reasons.size) reasons.add("Store ordering paused");
    }
    if (!reasons.size && (!result.published || row.publicationState && row.publicationState !== "published"))
      reasons.add("Awaiting activation");
    states.set(key(option), [...reasons]);
    if (!reasons.size) checked.add(id);
  }
  // A draft can have new, reordered, renamed or deleted options. Map the
  // intersection only, and retain the applied total even for deleted rows.
  result.variants.forEach((variant, i) => {
    variant.blockers = states.get(key(raw.variants?.[i] || raw)) ||
      ["Option not yet matched to active catalogue"];
    variant.shoppable = !variant.blockers.length;
  });
  result.shoppableVariants = checked.size;
  return {
    shoppable: checked.size, comparisonCandidates, stockedMissing,
    verified: actual.filter(proof => proof.verificationStatus === "verified").length,
    needsReview: actual.some(proof => ["review", "conflict"].includes(proof.verificationStatus)),
  };
}

module.exports = { evidence, price, maySplit, coveredSubset, liveStatus };
