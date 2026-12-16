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
    ["Official variant prices disagree.", "A verified MRP is missing.", "Connect an authoritative inventory feed.",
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

function syncPreview({ product, pricingDetails, reason, allowEstimate, source, raw, fields, display, mrpVerified, row, job, first }) {
  if (!display) {
    if (product.previewStatus) product.previewStatus = undefined;
    return;
  }
  const pending = mrpVerified ? "stock" : "price";
  if (!first && !source.syncStock) {
    if (product.previewStatus) {
      product.previewStatus.pending = pending;
      product.previewStatus.estimateUntil = undefined;
      product.previewStatus.retailUntil = undefined;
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
  const retailUntil = estimates && require("./retailDisplay").commitment({
    source, row, raw, prices, pricingDetails, mrpVerified, reason, until:estimateUntil,
  });
  if (retailUntil) options.forEach((option,i)=>{
    const { customerUnitAmount, comparison } = prices[i];
    option.retailPaise = customerUnitAmount;
    if (comparison && comparison.reference - comparison.savings === customerUnitAmount &&
        comparison.reference > customerUnitAmount) {
      option.referencePaise = comparison.reference;
      option.badge = comparison.badge;
    }
  });
  product.previewStatus = { pending, expires: checked + lifetime, options, estimateUntil,
    retailUntil:retailUntil || undefined };
}

function publicPreview(status) {
  if (!["stock", "price"].includes(status?.pending)) return;
  const fresh = Number.isFinite(status.expires) && status.expires > Date.now();
  // Private research, proposed prices and hold reasons stay in admin.
  const retailUntil = fresh && Number.isFinite(status.retailUntil) &&
    status.retailUntil > Date.now() ? Math.min(status.expires,status.retailUntil) : 0;
  const options = fresh && Array.isArray(status.options) ? status.options.map(({size, color, state, retailPaise, referencePaise, badge}) => ({
    ...(retailUntil && Number.isSafeInteger(retailPaise) && retailPaise > 0 ? {
      retailPaise,
      ...(Number.isSafeInteger(referencePaise) && referencePaise > retailPaise ?
        { referencePaise, badge:badge === true } : {}),
    } : {}),
    size: typeof size === "string" ? size : "",
    color: typeof color === "string" ? color : "",
    state: ["sold", "available", "preorder", "backorder"].includes(state) ? state : "unknown",
  })) : [];
  return { ...(retailUntil ? {retailUntil} : {}), expires: fresh ? status.expires : 0, options };
}

const displayFields = new Set((
  "_id id slug name productCode description category subcategory gender brand material " +
  "image images colorImages videoUrl highlights specifications careInstructions whatsIncluded " +
  "sizes colors optionLabels tags searchAliases createdAt publishedAt isNew isNewArrival"
).split(" "));
// Trim catalogue previews on the database server before transferring the
// product list. Active items still pass through the full private-field
// exclusion. The customer serializer independently enforces freshness.
function compactPreviews({ includeStatus = true } = {}) {
  const fields = Object.fromEntries(Array.from(displayFields, k => [k, "$" + k]));
  fields.catalogueOnly = true;
  if (includeStatus) fields.previewStatus = "$previewStatus";
  return { $replaceWith: { $cond: [{ $eq: ["$catalogueOnly", true] }, fields, "$$ROOT"] } };
}

function customerView(product) {
  if (!product.catalogueOnly) {
    if (!product.previewStatus) return product;
    const { previewStatus, ...active } = product;
    return active;
  }
  const card = Object.fromEntries(Object.entries(product).filter(([k]) => displayFields.has(k)));
  return { ...card, catalogueOnly: true, purchasable: false, price: null,
    previewStatus: publicPreview(product.previewStatus),
    stock: 0, stockStatus: "unavailable", delivery: { available: false } };
}
module.exports = { visible, authorized, mayDisplay, observation, customerView, syncPreview, compactPreviews };
