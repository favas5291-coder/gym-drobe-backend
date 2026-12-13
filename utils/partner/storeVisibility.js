"use strict";

// Only the storefront readers opt into previews. Order, reservation, offer,
// kit and payment queries still require an active, verified product.
const visible = {
  $or: [
    { isActive: true, catalogueOnly: { $ne: true } },
    { isActive: false, catalogueOnly: true, partnerArchived: { $ne: true }, partnerListing: { $type: "objectId" } },
  ],
};

function authorized(source) {
  const rights = source.cataloguePermission;
  return Boolean(rights?.showPending && rights.approvedAt && rights.origin === source.origin &&
    rights.supplier && String(rights.supplier) === String(source.supplier));
}

// A price/stock check is a sale restriction. It must never relax a content,
// identity, supplier, moderation or publication restriction.
function mayDisplay({row, product, source, job, supplier, state, reason, raw}) {
  return !!(state === "blocked" && !row.publicationHold && !row.mediaHealth?.broken &&
    !product.partnerArchived && !row.overrides?.unpublish && !source.paused &&
    !source.awaitingPublication && authorized(source) && !supplier?.marketplaceAccount &&
    supplier?.status === "active" && supplier.verification?.status === "verified" &&
    supplier.fulfillment?.dispatchToCustomer && raw.fulfillmentReady === true &&
    !raw.discontinued && !raw.publicationRestricted &&
    (job.mode === "publish" || product.catalogueOnly || (source.autoPublish && source.releaseWhenReady)) &&
    ["A verified MRP is missing.", "Connect an authoritative inventory feed.",
      "Confirm single-unit fulfilment or connect a quantity feed.", "Stock verification pending."].includes(reason));
}

// These are observations at the brand, separate from our local reservation
// ledger. A true flag without a quantity never creates a unit for checkout.
function observation(v) {
  const restriction = require("./deferredStock").restriction(v);
  if (restriction) return restriction;
  if (v.availability === false || v.availability === "out_of_stock") return "sold";
  if (v.stock != null) {
    if (!/^\d+$/.test(String(v.stock))) return "unknown";
    return Number(v.stock) > 0 ? "available" : "sold";
  }
  return v.availability === true ? "available" : "unknown";
}

function syncPreview({ product, allowEstimate, source, raw, fields, display, mrpVerified, row, job, first }) {
  if (!display) {
    if (product.previewStatus) product.previewStatus = undefined;
    return;
  }
  const pending = mrpVerified ? "stock" : "price";
  if (!first && !source.syncStock) {
    if (product.previewStatus) {
      product.previewStatus.pending = pending;
      product.previewStatus.estimateUntil = undefined;
    }
    else product.previewStatus = { pending, options: [], expires: 0 };
    return;
  }
  // A replay of saved rows may not renew stock freshness.
  const checked = Number(job.existingOnly ? row.lastVerified || 0 : job.observedAt || Date.now());
  const lifetime = Math.max(15, Math.min(1440, source.interval || 0) * 2) * 60000;
  const offers = raw.variants || [raw];
  // Use the same validated labels and tuple order as the price normalizer.
  const options = fields.variantPrices.map(({ color, size }, index) => ({
    color, size, state: observation(offers[index]),
  }));
  // Store only validated customer amounts. Do not turn a quote into an
  // orderable price, expose a source cost or promote an unverified discount.
  const prices = fields.variantPrices;
  const estimates = allowEstimate && authorized(source) && source.currency === "INR" &&
    prices.length > 0 && prices.length === offers.length &&
    prices.every(v => Number.isSafeInteger(v.customerUnitAmount) && v.customerUnitAmount > 0 &&
      (v.mrpUnitAmount == null || v.customerUnitAmount <= v.mrpUnitAmount));
  let estimateUntil;
  if (estimates) {
    estimateUntil = checked + lifetime;
    options.forEach((option, i) => {
      const end = offers[i].saleEnd ?? raw.saleEnd;
      if (end) estimateUntil = Math.min(estimateUntil, Date.parse(end));
      option.estimatePaise = prices[i].customerUnitAmount;
    });
  }
  product.previewStatus = { pending, expires: checked + lifetime, options, estimateUntil };
}

function publicPreview(status) {
  if (!["stock", "price"].includes(status?.pending)) return;
  const fresh = Number.isFinite(status.expires) && status.expires > Date.now();
  const estimateUntil = fresh && Number.isFinite(status.estimateUntil) &&
    status.estimateUntil > Date.now() ? status.estimateUntil : 0;
  const options = fresh && Array.isArray(status.options) ? status.options.map(({size, color, state, estimatePaise}) => ({
    ...(estimateUntil && Number.isSafeInteger(estimatePaise) && estimatePaise > 0 ? { estimatePaise } : {}),
    size: typeof size === "string" ? size : "",
    color: typeof color === "string" ? color : "",
    state: ["sold", "available", "preorder", "backorder"].includes(state) ? state : "unknown",
  })) : [];
  return { ...(estimateUntil ? { estimateUntil } : {}), pending: status.pending, expires: fresh ? status.expires : 0, options };
}

const displayFields = new Set((
  "_id id slug name productCode description category subcategory gender brand material " +
  "image images colorImages videoUrl highlights specifications careInstructions whatsIncluded " +
  "sizes colors optionLabels tags searchAliases createdAt publishedAt isNew isNewArrival"
).split(" "));
function customerView(product) {
  if (!product.catalogueOnly) {
    if (!product.previewStatus) return product;
    const { previewStatus, ...active } = product;
    return active;
  }
  const card = Object.fromEntries(Object.entries(product).filter(([k]) => displayFields.has(k)));
  return { ...card, catalogueOnly: true, purchasable: false, price: null,
    previewStatus: publicPreview(product.previewStatus),
    stock: 0, stockStatus: "verification-pending", delivery: { available: false } };
}
module.exports = { visible, authorized, mayDisplay, customerView, syncPreview };
