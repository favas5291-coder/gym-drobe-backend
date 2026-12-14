"use strict";

// For an approved status-only shop, publish only the variants with complete
// price evidence. The source snapshot keeps *all* variants for the next pass.
// Never shrink a counted-stock ledger, edit protected prices, or drop a
// consumed allowance. In those cases use the ordinary whole-product hold.
function canSplit(source) {
  return source.platform === "shopify" && source.repairEnabled && !source.reservationUrl &&
    source.statusSales === true && source.syncStock && source.syncPrice &&
    source.autoPublish === true && source.releaseWhenReady === true &&
    !source.awaitingPublication && !source.paused && source.dispatchConfirmed &&
    source.pricingBasis !== "supplierCost" && require("./storeVisibility").authorized(source);
}

const key = v => JSON.stringify([v.color || "", v.size || ""]);
const verified = v => Number.isSafeInteger(v?.mrpUnitAmount) &&
  v.customerUnitAmount > 0 && v.mrpUnitAmount >= v.customerUnitAmount;

function verifiedOptions(fields, source, raw, prior) {
  const slots = fields.availabilityOptions;
  if (!source.mrpRequired || !slots?.length || !canSplit(source) ||
      fields.stock !== 0 || slots.length !== fields.variantPrices.length ||
      slots.length !== raw.variants?.length || raw.pageMrp?.conflicts?.length ||
      require("./mrp").exempt(source, raw)) return;
  const prices = fields.variantPrices.filter(verified);
  if (!prices.length || prices.length === slots.length) return;
  const kept = new Set(prices.map(key));
  // A previous purchase may still be cancelled. Its original tuple must
  // remain addressable even when the supplier now reports it sold out.
  if (prior?.availabilityOptions?.some(v =>
    v.available && v.remaining === 0 && !kept.has(key(v)))) return;
  if (slots.some((v,i) => !raw.variants[i].id || key(v) !== key(fields.variantPrices[i]) ||
    (!kept.has(key(v)) && v.available && v.remaining === 0))) return;
  const options = slots.filter(v => kept.has(key(v)));
  if (!options.some(o => o.available && o.remaining === 1)) return;
  const colors = [...new Set(prices.map(v => v.color).filter(Boolean))];
  const sizes = [...new Set(prices.map(v => v.size).filter(Boolean))];
  const variants = Object.create(null);
  for (const v of prices) {
    if (v.color) (variants[v.color] ??= Object.create(null))[v.size || "default"] = 0;
    else if (v.size) variants[v.size] = 0;
  }
  const colorImages = fields.colorImages?.filter(g => colors.includes(g.color));
  const first = colorImages?.find(g => g.color === colors[0])?.images;
  return { ...fields, sizes, colors, variants, variantPrices: prices, availabilityOptions: options,
    ...(first?.length && colors.length < fields.colors.length ? { images: first, image: first[0] } : {}),
    variantSkus: fields.variantSkus.filter(v => kept.has(key(v))),
    ...(colorImages ? { colorImages } : {}),
    price: Math.min(...prices.map(v => v.customerUnitAmount)) / 100 };
}

// Live evidence must cover every published option. A request for a hidden
// sibling must fail even if its price and current stock match an active size.
function coversPublished(product, live, source) {
  if (!canSplit(source) || product.marketplaceAccount || !product.variantPrices?.length ||
      product.variantPrices.length !== product.availabilityOptions?.length ||
      product.variantPrices.length >= live.variantPrices.length ||
      live.availabilityOptions?.length !== live.variantPrices.length) return false;
  const now = new Map(live.variantPrices.map(v => [key(v), v]));
  return product.variantPrices.every(v => verified(v) && verified(now.get(key(v))));
}

module.exports = { verifiedOptions, coversPublished };
