"use strict";

// Prices enter and leave this module as INR decimal amounts. Internally all
// rounding and comparisons use integer paise and integer basis points.
function hundredths(value, label, maximum) {
  if (!["number", "string"].includes(typeof value))
    throw new Error("Invalid " + label);
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) throw new Error("Invalid " + label);
  const result =
    Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  if (result > maximum) throw new Error(label + " exceeds supported range");
  return result;
}

function quote({
  sourcePrice,
  markup = 10,
  priceMode = "percentage",
  fixedAmount = 99,
  currency,
  mrp,
  override,
  rounding = "paise",
}) {
  if (currency !== "INR") throw new Error("An INR source price is required");
  const source = hundredths(sourcePrice, "source selling price", 10000000000);
  if (!source) throw new Error("A positive source selling price is required");
  if (
    !["percentage", "smart99", "exact99", "fixed", "manual"].includes(priceMode)
  )
    throw Error("Invalid pricing method");
  if (priceMode === "manual" && override == null)
    throw Error("Set a manual selling price for this product.");
  if (!["paise", "rupee"].includes(rounding))
    throw Error("Invalid rounding policy");
  let baseMarkupPaise;
  if (priceMode === "percentage") {
    const basisPoints = hundredths(markup, "markup", 100000);
    baseMarkupPaise = Number(
      (BigInt(source) * BigInt(basisPoints) + 5000n) / 10000n,
    );
  } else
    baseMarkupPaise =
      priceMode === "fixed"
        ? hundredths(fixedAmount, "fixed markup", 10000000000)
        : 9900;
  const calculated = source + baseMarkupPaise;
  let selling = calculated;
  if (override != null) {
    selling = hundredths(override, "override price", 10000000000);
    baseMarkupPaise = selling - source;
  } else if (priceMode === "smart99")
    selling = Math.ceil((calculated + 100) / 10000) * 10000 - 100;
  else if (priceMode === "percentage" && rounding === "rupee")
    selling = Math.round(calculated / 100) * 100;
  if (selling <= 0 || selling > 10000000000)
    throw new Error("Selling price outside catalogue range");
  if (mrp != null && selling > hundredths(mrp, "MRP", 10000000000))
    throw new Error("Selling price exceeds the supplied MRP");
  return {
    sourcePaise: source,
    sellingPaise: selling,
    markupPaise: selling - source,
    baseMarkupPaise,
    adjustmentPaise: selling - source - baseMarkupPaise,
  };
}

function offerQuote(raw, v, source, overrides = {}) {
  const supplierCost = v.supplierCost ?? raw.supplierCost;
  if (source.pricingBasis === "supplierCost" && supplierCost == null)
    throw Error("Supply the agreed supplier cost for every variant.");
  const retail = v.sourcePrice ?? raw.sourcePrice;
  const ceiling = v.mrp ?? raw.mrp;
  const canLimit =
    ceiling != null &&
    source.ceilingProfit != null &&
    source.priceMode === "smart99" &&
    overrides?.price == null;
  const amount = quote({
    sourcePrice: source.pricingBasis === "supplierCost" ? supplierCost : retail,
    currency: v.currency || raw.currency || source.currency,
    priceMode: source.priceMode || "percentage",
    fixedAmount: source.fixedAmount,
    markup: source.markup,
    rounding: source.rounding,
    override: overrides?.price,
    mrp: canLimit ? undefined : ceiling,
  });
  // An explicit supplier-level exception can lower the automated price only.
  // Never make the exception when cost or any component of the margin is unknown.
  if (canLimit && amount.sellingPaise > hundredths(ceiling, "MRP", 1e10)) {
    const limit = hundredths(ceiling, "MRP", 1e10);
    if (!limit || limit < amount.sourcePaise)
      throw Error(
        "Price exceeds MRP and the source price is above the ceiling.",
      );
    Object.assign(amount, {
      sellingPaise: limit,
      markupPaise: limit - amount.sourcePaise,
      adjustmentPaise: limit - amount.sourcePaise - amount.baseMarkupPaise,
      ceilingApplied: true,
    });
  }
  const profit = estimateProfit(amount.sellingPaise, {
    ...overrides?.expenses,
    supplierCost: overrides?.expenses?.supplierCost ?? supplierCost,
  });
  if (
    amount.ceilingApplied &&
    (profit == null ||
      profit < hundredths(source.ceilingProfit, "minimum profit", 1e10))
  )
    throw Error(
      "Price exceeds MRP. Verify all supplier costs and minimum profit before selling at the ceiling.",
    );
  return {
    ...amount,
    profitPaise: profit,
    retail: retail ?? null,
    supplierCost: supplierCost ?? null,
  };
}
function estimateProfit(sellingPaise, expenses) {
  const fields = ["supplierCost", "gatewayCharges", "shipping", "tax"];
  if (fields.some((key) => expenses?.[key] == null)) return null;
  return (
    sellingPaise -
    fields.reduce(
      (sum, key) => sum + hundredths(expenses[key], key, 10000000000),
      0,
    )
  );
}

// The catalogue price represents the lowest-priced variant. Only report a listing-level
// margin when all variants share the same sale price and known procurement cost.
function listingProfit(price, raw, overrides) {
  const offers = raw.variants || [raw];
  if (
    new Set(offers.map((v) => String(v.sourcePrice ?? raw.sourcePrice)))
      .size !== 1 &&
    overrides?.price == null
  )
    return null;
  const negotiated = new Set(
    offers.map((v) => v.supplierCost ?? raw.supplierCost),
  );
  return estimateProfit(Math.round(price * 100), {
    ...overrides?.expenses,
    supplierCost:
      overrides?.expenses?.supplierCost ??
      (negotiated.size === 1 ? [...negotiated][0] : null),
  });
}
module.exports = {
  offerQuote,
  quote,
  estimateProfit,
  hundredths,
  listingProfit,
};
