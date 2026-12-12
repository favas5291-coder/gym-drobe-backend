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
  currency,
  mrp,
  override,
  rounding = "paise",
}) {
  if (currency !== "INR") throw new Error("An INR source price is required");
  const source = hundredths(sourcePrice, "source selling price", 10000000000);
  if (!source) throw new Error("A positive source selling price is required");
  const basisPoints = hundredths(markup, "markup", 100000);
  const calculated = Number(
    (BigInt(source) * BigInt(10000 + basisPoints) + 5000n) / 10000n,
  );
  if (!["paise", "rupee"].includes(rounding))
    throw new Error("Invalid rounding policy");
  const selling =
    override == null
      ? rounding === "rupee"
        ? Math.round(calculated / 100) * 100
        : calculated
      : hundredths(override, "override price", 10000000000);
  if (selling <= 0 || selling > 10000000000)
    throw new Error("Selling price outside catalogue range");
  if (mrp != null && selling > hundredths(mrp, "MRP", 10000000000))
    throw new Error("Selling price exceeds the supplied MRP");
  return {
    sourcePaise: source,
    sellingPaise: selling,
    markupPaise: selling - source,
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
module.exports = { quote, estimateProfit, hundredths, listingProfit };
