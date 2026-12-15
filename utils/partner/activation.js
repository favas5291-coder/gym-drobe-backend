"use strict";

const { current } = require("./mrp");
const { protectedListing } = require("./publication");
const { authorized } = require("./storeVisibility");

// Re-evaluate these conditions on each worker lease. A queued request is
// never permission to change settings, adopt an MRP draft or resume a pause.
function restriction(source, revision) {
  if (!source || !source.platform || source.configurationRevision !== revision)
    return "Refresh the saved brand settings and retry.";
  const rights = source.cataloguePermission;
  if (source.paused || source.awaitingPublication || !rights?.approvedAt ||
      !rights.supplier || String(rights.supplier) !== String(source.supplier) ||
      rights.origin !== source.origin || !source.autoPublish || !source.releaseWhenReady)
    return "This brand needs saved publication and automatic release approval.";
  if (!source.repairEnabled || !source.syncStock || !source.syncPrice)
    return "Enable stock, price and verification checks before activation.";
  const policy = source.mrpPolicy;
  if (policy?.mode && policy.mode !== "auto" && !current(policy))
    return "Renew approval for the saved MRP source.";
}

function scope(connection) {
  return {
    connection, product: { $type: "objectId" },
    publicationState: { $in: ["published", "blocked"] },
    publicationHold: { $ne: true }, discontinued: { $ne: true },
    "overrides.unpublish": { $ne: true }, "overrides.price": null,
  };
}

// Only an existing, reciprocally linked public product may be considered.
// A catalogue preview under saved release approval is already public. An
// inactive editor product or a newly discovered supplier row is not.
function inScope(source, { id, canonical, listing }, product) {
  if (!listing?.applied?.fields || !product || !canonical ||
      listing.externalId !== id || listing.canonical !== canonical ||
      product.meeshoProductLink !== canonical ||
      !product.partnerListing?.equals(listing._id) ||
      !product.supplier?.equals(source.supplier) ||
      !product._id.equals(listing.product) ||
      !["published", "blocked"].includes(listing.publicationState) ||
      listing.publicationHold || listing.overrides?.price != null ||
      listing.mediaHealth?.broken || protectedListing(listing, product, source))
    return false;
  return product.isActive === true && !product.catalogueOnly ||
    product.isActive === false && product.catalogueOnly === true &&
    ["stock", "price"].includes(product.previewStatus?.pending) && authorized(source);
}

module.exports = { restriction, scope, inScope };
