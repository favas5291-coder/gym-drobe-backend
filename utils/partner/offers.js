"use strict";
const { hundredths, restrictedPrice } = require("./pricing");

function windowOf(raw, variant) {
  const start = variant.saleStart ?? raw.saleStart;
  const end = variant.saleEnd ?? raw.saleEnd;
  const parse = (value) => (value ? Date.parse(value) : null);
  return { start: parse(start), end: parse(end) };
}
function active(raw, v, now = Date.now()) {
  const { start, end } = windowOf(raw, v);
  return (start === null || start <= now) && (end === null || end > now);
}
// Never borrow a parent compare-at price for a differently priced option.
function comparison(raw, v, rule, selling, now = Date.now()) {
  if (!rule.autoOffers || !active(raw, v, now) || restrictedPrice(raw, v) ||
      !Number.isSafeInteger(selling) || selling <= 0) return null;
  const list =
    v.regularPrice ??
    v.compare_at_price ??
    v.regular_price ??
    (v.sourcePrice == null ? raw.regularPrice : null);
  if (list == null || list === "") return null;
  try {
    const reference = hundredths(list, "brand list price", 1e10);
    const source = hundredths(v.sourcePrice ?? raw.sourcePrice, "source", 1e10);
    const mrp = v.mrp ?? raw.mrp;
    if (
      !source ||
      reference <= source ||
      reference <= selling ||
      (mrp != null && reference > hundredths(mrp, "MRP", 1e10))
    )
      return null;
    const savings = reference - selling;
    const percent = Math.floor((savings * 100) / reference);
    return {
      reference,
      savings,
      percent,
      badge: percent >= Math.max(1, rule.minBadge ?? 1),
      collection: rule.offerCollection !== false,
      expires: windowOf(raw, v).end,
    };
  } catch {
    return null;
  }
}
function snapshot(product, size, color, now = Date.now()) {
  if (!(product.offerUntil > now)) return {};
  const row = product.variantPrices?.find(
    (r) => (r.size || "") === (size || "") && (r.color || "") === (color || ""),
  );
  const offer = row?.comparison ?? (!row ? product.listComparison : null);
  if (
    !offer ||
    (offer.expires != null && now >= offer.expires) ||
    offer.reference - offer.savings !==
      (row?.customerUnitAmount ?? Math.round(product.price * 100))
  )
    return {};
  return { brandListPaise: offer.reference };
}
function structuredList(offer) {
  const prices = []
    .concat(offer?.priceSpecification || [])
    .filter(
      (p) =>
        /(?:^|\/)(?:StrikethroughPrice|ListPrice)$/.test(p?.priceType) &&
        (!p.priceCurrency || p.priceCurrency === offer.priceCurrency),
    );
  return prices.length === 1 ? prices[0].price : undefined;
}
module.exports = { comparison, snapshot, active, structuredList };

// Only include comparison copy for an unambiguous, current selection.
module.exports.reminder = function (product, selection) {
  const { brandListPaise } = snapshot(
    product,
    selection.size,
    selection.colour,
  );
  if (!brandListPaise) return "";
  const row = product.variantPrices?.find(
    (v) =>
      (v.size || "") === selection.size && (v.color || "") === selection.colour,
  );
  const paid = row?.customerUnitAmount ?? Math.round(product.price * 100);
  const amount = (p) =>
    "₹" + (p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return (
    amount(paid) +
    " · Brand list price " +
    amount(brandListPaise) +
    " · Save " +
    amount(brandListPaise - paid)
  );
};
