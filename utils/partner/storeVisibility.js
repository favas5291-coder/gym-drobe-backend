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

const displayFields = new Set((
  "_id id slug name productCode description category subcategory gender brand material " +
  "image images colorImages videoUrl highlights specifications careInstructions whatsIncluded " +
  "sizes colors optionLabels tags searchAliases createdAt publishedAt isNew isNewArrival"
).split(" "));
function customerView(product) {
  if (!product.catalogueOnly) return product;
  const card = Object.fromEntries(Object.entries(product).filter(([k]) => displayFields.has(k)));
  return { ...card, catalogueOnly: true, purchasable: false, price: null,
    stock: 0, stockStatus: "out-of-stock", delivery: { available: false } };
}
module.exports = { visible, authorized, mayDisplay, customerView };
