"use strict";

// Public promotions use the catalogue's current publication and reservation
// ledger. The live supplier recheck stays at checkout, never on a shelf view.
const { Types } = require("mongoose");
const Product = require("../models/Product");
const Supplier = require("../models/Supplier");
const { Account } = require("../models/Marketplace");
const { Connection, Failure, Listing } = require("../models/PartnerImport");
const { cardProjection } = require("./catalogueCards");
const { available } = require("./homeCardPlacements");
const { publicReviewSummary, reviewSummaryLookup } = require("./publicReviewSummary");
const { customerView } = require("./partner/storeVisibility");
const { exempt } = require("./partner/mrp");
const { orderable, tuple } = require("./partner/variantLedger");
const { getTotalStock, getVariantStock } = require("./orderInventory");
const { getDiscountedPrice } = require("./orderPricing");

function invalid() {
  throw Object.assign(new Error("Invalid promotion product selection."), { status: 400 });
}

function label(value = "") {
  if (typeof value !== "string" || value.length > 100 || /[\x00-\x1f\x7f]/.test(value)) invalid();
  return value.trim().normalize("NFC");
}

function selection({ brand, productIds = [], category, q, search, limit = 12 }) {
  brand = label(brand);
  category = label(category);
  const term = label(q ?? search);
  if (!brand || !Array.isArray(productIds) || productIds.length > 100 ||
      !["string", "number"].includes(typeof limit) || !/^(?:[1-9]\d?|100)$/.test(String(limit))) invalid();
  const ids = [...new Set(productIds.map(value => {
    const id = value instanceof Types.ObjectId ? String(value) : value;
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) invalid();
    return id.toLowerCase();
  }))];
  const match = {
    brand, isActive: true, catalogueOnly: { $ne: true }, partnerArchived: { $ne: true }, $expr: available,
  };
  if (ids.length) match._id = { $in: ids.map(id => new Types.ObjectId(id)) };
  if (category) match.category = category;
  if (term) {
    const literal = new RegExp(term.replace(/[.*+?^$()|[\]\\]/g, "\\$&"), "i");
    match.$or = [{ name: literal }, { category: literal }, { brand: literal }];
  }
  return { match, ids, limit: Number(limit) };
}

// Keep identity comparisons in the collection's exact collation, separate
// from the case-insensitive brand index. Batch by page rather than per card.
function approvedListings(ids) {
  if (!ids.length) return [];
  return Listing.aggregate([
    { $match: {
      _id: { $in: ids }, publicationState: { $in: [null, "published"] },
      publicationHold: { $ne: true }, discontinued: { $ne: true }, "overrides.unpublish": { $ne: true },
      "mediaHealth.broken": { $ne: true }, "source.inventoryUrl": { $type: "string", $ne: "" },
      problem: { $in: [null, ""] }, verificationError: { $in: [null, ""] },
    } },
    { $lookup: {
      from: Failure.collection.name, localField: "connection", foreignField: "connection",
      let: { identity: "$externalId" }, as: "failures",
      pipeline: [{ $match: { open: true, $expr: { $eq: ["$identity", "$$identity"] } } },
        { $limit: 1 }, { $project: { _id: 1 } }],
    } },
    { $match: { "failures.0": { $exists: false } } },
    { $lookup: {
      from: Connection.collection.name, localField: "connection", foreignField: "_id", as: "shop",
      pipeline: [
        { $match: { paused: { $ne: true }, awaitingPublication: { $ne: true },
          $nor: [{ "mrpPolicy.mode": "feed", lastError: { $gt: "" } }] } },
        { $project: { supplier: 1, interval: 1, statusSales: 1, mrpRequired: 1, mrpPolicy: 1 } },
      ],
    } },
    { $unwind: "$shop" },
    { $project: { product: 1, "source.id": 1, lastVerified: 1, shop: 1 } },
  ]);
}

const byId = rows => new Map(rows.map(r => [String(r._id), r]));

async function permissions(rows) {
  const refs = field => rows.map(row => row[field]).filter(Boolean);
  const suppliers = refs("supplier");
  const accounts = refs("marketplaceAccount");
  const [approved, imports, merchants] = await Promise.all([
    suppliers.length ? Supplier.aggregate([
      { $match: { _id: { $in: suppliers }, status: "active", "verification.status": "verified" } },
      { $project: { "fulfillment.dispatchToCustomer": 1 } },
    ]) : [],
    approvedListings(refs("partnerListing")),
    accounts.length && process.env.MARKETPLACE_ENABLED === "true" ? Account.find({
      _id: { $in: accounts }, status: "active",
    }).select("_id acceptance.digest").lean() : [],
  ]);
  return { suppliers: byId(approved), listings: byId(imports), accounts: byId(merchants) };
}

function eligible(product, access) {
  if (!orderable(product) || product.partnerArchived || !Number.isFinite(product.price)) return false;
  const supplier = access.suppliers.get(String(product.supplier));
  if (product.supplier && !supplier) return false;
  let needsMrp = false;
  if (product.partnerListing) {
    const listing = access.listings.get(String(product.partnerListing));
    const shop = listing?.shop;
    if (!shop || String(listing.product) !== String(product._id) ||
        String(shop.supplier) !== String(product.supplier) ||
        supplier?.fulfillment?.dispatchToCustomer !== true ||
        (product.availabilityOptions?.length && !shop.statusSales)) return false;
    // Match the catalogue observation freshness window. A stale import is
    // never refreshed by viewing a promotion.
    const lifetime = Math.max(15, Math.min(1440, shop.interval || 0) * 2) * 60000;
    const age = Date.now() - Number(listing.lastVerified);
    if (!(age >= 0 && age < lifetime)) return false;
    needsMrp = shop.mrpRequired !== false && !exempt(shop, listing.source || {});
  }
  const terms = product.marketplaceCommercial;
  if (product.marketplaceAccount) {
    const account = access.accounts.get(String(product.marketplaceAccount));
    if (!terms?.termsDigest || account?.acceptance?.digest !== terms.termsDigest ||
        (terms.expiryDate && !(new Date(terms.expiryDate).getTime() > Date.now()))) return false;
  }
  const prices = product.variantPrices;
  if (!prices?.length) {
    return !product.partnerListing && !product.marketplaceAccount &&
      getTotalStock(product) > 0 && getDiscountedPrice(product) > 0;
  }
  // Check stock on the same exact colour/size as the verified price.
  // A consumed one-unit allowance cannot be replaced by a brand stock flag.
  const offered = new Map((terms?.variants || []).map(v => [tuple(v), v.customerUnitAmount]));
  return prices.some(row => {
    const { customerUnitAmount: price, mrpUnitAmount: mrp, size, color } = row;
    if (!Number.isSafeInteger(price) || price < 1 ||
        ((needsMrp || mrp != null) && (!Number.isSafeInteger(mrp) || mrp < price)) ||
        (product.marketplaceAccount && offered.get(tuple(row)) !== price)) return false;
    return getVariantStock(product, size, color) > 0;
  });
}

function comparison(offer) {
  if (!offer || !Number.isSafeInteger(offer.reference) || !Number.isSafeInteger(offer.savings) ||
      !Number.isSafeInteger(offer.percent) || (offer.expires != null &&
        (!Number.isFinite(offer.expires) || offer.expires <= Date.now()))) return undefined;
  const { reference, savings, percent, expires } = offer;
  return { reference, savings, percent, expires, badge: offer.badge === true, collection: offer.collection === true };
}

function publicCard(row) {
  // Only copy explicitly projected public keys. Never spread a joined row.
  const card = {};
  for (const key of Object.keys(cardProjection)) {
    const field = key.split(".")[0];
    if (field !== "cardRank" && Object.hasOwn(row, field)) card[field] = row[field];
  }
  // Comparison evidence is a Mixed field. Keep only the public badge data.
  if (card.listComparison) card.listComparison = comparison(card.listComparison);
  if (card.variantPrices) card.variantPrices = card.variantPrices.map(v => ({
    size: v.size, color: v.color, customerUnitAmount: v.customerUnitAmount,
    mrpUnitAmount: v.mrpUnitAmount, taxInclusive: v.taxInclusive, comparison: comparison(v.comparison),
  }));
  return { ...customerView(card), id: String(row._id), ...publicReviewSummary(row.summary || []) };
}

async function promotionProducts(options = {}) {
  const { match, ids, limit } = selection(options);
  const found = new Map();
  const size = ids.length || Math.max(24, limit);
  // Restrict the result before looking up ratings and supplier permissions.
  // Skip withdrawn products and continue the same brand when necessary.
  while (found.size < limit) {
    const rows = await Product.aggregate([
      { $match: match }, { $sort: { _id: 1 } }, { $limit: size },
      { $project: {
        ...cardProjection, isActive: 1, partnerListing: 1, supplier: 1, marketplaceAccount: 1,
        "marketplaceCommercial.termsDigest": 1, "marketplaceCommercial.expiryDate": 1,
        "marketplaceCommercial.variants.color": 1, "marketplaceCommercial.variants.size": 1,
        "marketplaceCommercial.variants.customerUnitAmount": 1,
      } },
      reviewSummaryLookup(),
    ]).collation({ locale: "en", strength: 2 });
    if (!rows.length) break;
    const access = await permissions(rows);
    for (const row of rows) {
      if (row.brand?.normalize("NFC").toLowerCase() !== match.brand.toLowerCase() ||
          !eligible(row, access)) continue;
      found.set(String(row._id), publicCard(row));
    }
    if (ids.length || rows.length < size) break;
    match._id = { $gt: rows.at(-1)._id };
  }
  const cards = ids.length ? ids.map(id => found.get(id)).filter(Boolean) : [...found.values()];
  return cards.slice(0, limit);
}

module.exports = { promotionProducts };
