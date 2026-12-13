"use strict";
const { hundredths, estimateProfit } = require("./pricing");
const { getDiscountedPrice } = require("../orderPricing");
const option = v => JSON.stringify([v.size || "", v.color || ""]);
const key = v => v.id != null ? "id:" + v.id : option(v);
const changed = (old, next) => old > 0 && next > 0 && Math.abs(next - old) * 4 >= old;

// Never use a proposed quote to stand in for a protected editor price.
function sellingPrices(product) {
  const amounts = new Map((product.variantPrices || []).map(v => [option(v), v.customerUnitAmount]));
  if (amounts.size) return v => amounts.get(option(v));
  const paise = Math.round(getDiscountedPrice(product) * 100);
  return () => paise;
}

function checkProtectedCeilings(product, incoming) {
  const selling = sellingPrices(product);
  for (const v of incoming) {
    if (v.mrpUnitAmount != null && selling(v) > v.mrpUnitAmount)
      throw Error("Protected price exceeds the supplied MRP. Review the saved override.");
  }
}

// A malformed historical row must not prevent a valid replacement from syncing.
function candidatePaise(value) {
  try {
    return hundredths(value, "source price", 1e10);
  } catch {
    return null;
  }
}

function reviewVariants({ details, prior, raw, product, before, overrides, previousRisk }) {
  const prices = sellingPrices(product);
  const priorPrices = sellingPrices(before);
  const previous = new Map();
  for (const v of (Array.isArray(prior?.variants) ? prior.variants : [prior])) {
    if (v) previous.set(key(v), candidatePaise(v.sourcePrice ?? prior.sourcePrice));
  }
  let movements = 0;
  let losses = 0;
  let atCost = 0;
  for (const [index, detail] of details.entries()) {
    const v = raw.variants?.[index] || raw;
    const current = prices(detail);
    if (!Number.isSafeInteger(current) || current < 1) continue;
    const retail = candidatePaise(v.sourcePrice ?? raw.sourcePrice);
    const old = previous.get(key(v));
    if (changed(old, retail) || changed(priorPrices(detail), current)) movements++;

    const cost = overrides?.expenses?.supplierCost ?? detail.supplierCost;
    if (cost != null) {
      const net = estimateProfit(current, { ...overrides?.expenses, supplierCost: cost });
      if (net != null && net <= 0) {
        losses++;
        continue;
      }
    }
    // A public retail price is a comparison for manual purchasing. It does
    // not establish either a negotiated supplier cost or a net contribution.
    const basis = cost == null ? retail : candidatePaise(cost);
    if (basis > 0 && current <= basis) atCost++;
  }
  const issues = [];
  const risk = losses ? "net" : atCost ? "gross" : null;
  if (movements) issues.push({
    type: "large-price-change",
    message: "Source or selling price changed by at least 25% for " + movements + " option(s).",
  });
  if (risk && previousRisk !== risk) issues.push({
    type: "margin-warning",
    message: losses
      ? "No positive estimated contribution for " + losses + " option(s). Review costs and overrides."
      : "Selling price is at or below purchase price for " + atCost + " option(s). Review sourcing.",
  });
  return { issues, risk };
}
module.exports = { reviewVariants, checkProtectedCeilings };
