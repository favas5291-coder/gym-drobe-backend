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
  Number.isSafeInteger(v.customerUnitAmount) && v.customerUnitAmount > 0 &&
  v.mrpUnitAmount >= v.customerUnitAmount;

function verifiedOptions(fields, source, raw, prior) {
  const slots = fields.availabilityOptions;
  if (!source.mrpRequired || !slots?.length || !canSplit(source) ||
      fields.stock !== 0 || prior?.stock > 0 || slots.length !== fields.variantPrices.length ||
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

// A supplier can withdraw a sibling's MRP between publication and checkout.
// Apply the same strict rules as the split publisher to every *ordered*
// option. Never include a variant which was not itself approved and published.
function coversSelection(product, live, source, items) {
  if (!canSplit(source) || product.marketplaceAccount || !product.variantPrices?.length ||
      !items?.length || product.stock !== 0 || live.stock !== 0 ||
      product.variantPrices.length !== product.availabilityOptions?.length ||
      live.availabilityOptions?.length !== live.variantPrices.length) return false;
  const published = new Map(product.variantPrices.map(v => [key(v), v]));
  const slots = new Map(product.availabilityOptions.map(v => [key(v), v]));
  const now = new Map(live.variantPrices.map(v => [key(v), v]));
  if (published.size !== product.variantPrices.length || now.size !== live.variantPrices.length ||
      !product.variantPrices.every(v => verified(v) && slots.has(key(v)))) return false;
  // Supplier catalogues can retire an unselected option between checks.
  // Keep committed tuples protected for cancellations. Every ordered
  // option still needs a live match, including its exact ID and SKU at checkout.
  for (const [tuple, slot] of slots) {
    if (slot.available && slot.remaining === 0 && !now.has(tuple)) return false;
  }
  return items.every(item => {
    const tuple = key({ size: item.selectedSize, color: item.selectedColor });
    const before = published.get(tuple), current = now.get(tuple);
    return before && verified(current) && before.customerUnitAmount === current.customerUnitAmount;
  });
}

module.exports = { verifiedOptions, coversSelection, canSplit };
