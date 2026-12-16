const { visible, customerView } = require("./partner/storeVisibility");
const { Types } = require("mongoose");
const Product = require("../models/Product");
const { reviewSummaryLookup, publicReviewSummary } = require("./publicReviewSummary");

const { available, caps, homePlacementPipeline, placedRows } = require("./homeCardPlacements");

const genders = new Set(["men", "women", "unisex"]);
const accepted = new Set(["view", "limit", "after", "page", "category", "gender", "brand", "placement"]);

function invalidRequest() {
  return Object.assign(new Error("Invalid catalogue card filters or cursor."), { status: 400 });
}

function cardPage(query) {
  const { placement, after, page } = query;
  if (page !== undefined && (placement !== undefined || after !== undefined ||
      typeof page !== "string" || !/^[1-9]\d{0,4}$/.test(page) || Number(page) > 10000)) throw invalidRequest();
  if (placement !== undefined && (typeof placement !== "string" || !Object.hasOwn(caps, placement) ||
      after !== undefined || query.gender !== undefined || query.category !== undefined || query.brand !== undefined)) throw invalidRequest();
  const limit = query.limit ?? String(placement ? caps[placement] : 8);
  const category = query.category;
  const brand = query.brand;
  const gender = typeof query.gender === "string" ? query.gender.toLowerCase() : query.gender;
  if (Object.keys(query).some(key => !accepted.has(key)) ||
      typeof limit !== "string" || !/^[1-9]\d?$/.test(limit) || Number(limit) > (placement ? caps[placement] : 24) ||
      (category !== undefined && (typeof category !== "string" || !category.trim() ||
        category.length > 100 || /[,\x00-\x1f\x7f]/.test(category))) ||
      (brand !== undefined && (typeof brand !== "string" || !brand.trim() ||
        brand.length > 100 || /[\x00-\x1f\x7f]/.test(brand))) ||
      (gender !== undefined && !genders.has(gender))) throw invalidRequest();
  const match = { ...visible };
  // Literal equality only. Department aliases, multi-select and fuzzy search
  // continue through the full catalogue's existing client filtering.
  if (category) match.category = category.trim();
  if (brand) match.brand = brand.trim().normalize("NFC");
  if (gender) match.gender = gender;
  let cursor = null;
  if (after !== undefined) {
    const parts = typeof after === "string" && /^([0-3])\.([a-f\d]{24})$/i.exec(after);
    if (!parts) throw invalidRequest();
    cursor = { rank: Number(parts[1]), id: new Types.ObjectId(parts[2]) };
  }
  return { match, limit: Number(limit), cursor, placement,
    ...(page !== undefined ? { offset: (Number(page) - 1) * Number(limit) } : {}) };
}

// A card carries what the grid displays, including swatch and hover photos.
// The direct product endpoint supplies the rest of its gallery and record.
const projection = {
  catalogueOnly: 1, previewStatus: 1, _id: 1, name: 1, slug: 1, category: 1, subcategory: 1, brand: 1, gender: 1,
  price: 1, discount: 1, badge: 1, sizes: 1, colors: 1, variants: 1, availabilityOptions: 1, stock: 1, stockStatus: 1,
  image: 1, isFeatured: 1, isBestSeller: 1, isTrending: 1, createdAt: 1, publishedAt: 1,
  "delivery.available": 1, isNew: { $ifNull: ["$isNewArrival", { $ifNull: ["$isNew", false] }] },
  images: { $slice: [{ $ifNull: ["$images", []] }, 2] },
  colorImages: { $map: {
    input: { $ifNull: ["$colorImages", []] }, as: "group",
    in: { color: "$$group.color", images: { $slice: [{ $ifNull: ["$$group.images", []] }, 2] } },
  } },
  offerStarted:1, offerUntil:1, listComparison:1, "variantPrices.comparison":1,
  "variantPrices.size": 1, "variantPrices.color": 1, "variantPrices.customerUnitAmount": 1,
  "variantPrices.mrpUnitAmount": 1, "variantPrices.taxInclusive": 1, cardRank: 1,
};

function catalogueCardPipeline({ match, cursor, limit, offset = 0 }) {
  const keys = [];
  if (cursor) keys.push({ $match: { $or: [
    { cardRank: { $lt: cursor.rank } }, { cardRank: cursor.rank, _id: { $gt: cursor.id } },
  ] } });
  keys.push({ $sort: { cardRank: -1, _id: 1 } }, { $limit: offset + limit + 1 });
  if (offset) keys.push({ $skip: offset });
  return [
    { $match: match },
    // Sorting complete products makes deep offsets hold thousands of galleries,
    // price lists and option ledgers. Only rank and ID belong in this sort.
    { $project: { cardRank: { $add: [{ $cond: [available, 2, 0] }, { $cond: ["$isFeatured", 1, 0] }] } } },
    { $facet: { totals: [{ $count: "count" }], keys } },
    // Keep the lookahead key for continuation, without reading its media or
    // ratings. Reapply visibility in case a listing changed during this read.
    { $set: { selected: { $slice: ["$keys._id", limit] } } },
    { $lookup: {
      from: Product.collection.name, localField: "selected", foreignField: "_id",
      pipeline: [{ $match: match }, { $project: projection }, reviewSummaryLookup()],
      as: "rows",
    } },
  ];
}

async function queryCards(page) {
  if (page.placement) {
    const [result] = await Product.aggregate(homePlacementPipeline(page.placement, projection));
    return { products: placedRows(result, page.placement, page.limit), total: result.totals[0]?.count || 0 };
  }
  const find = params => Product.aggregate(catalogueCardPipeline(params)).collation({ locale: "en", strength: 2 });
  let { offset, limit } = page;
  let [result] = await find(page);
  // A bookmarked last page may have shrunk. Clamp once, without walking
  // earlier cursors. The empty catalogue has no nonzero starting offset.
  const count = result.totals[0]?.count || 0;
  if (offset && offset >= count) {
    offset = count ? Math.floor((count - 1) / limit) * limit : 0;
    if (count) [result] = await find({ ...page, offset });
  }
  // A lookup has no order guarantee. Use the sorted keys for both the cards
  // and the cursor, including when an item was withdrawn between stages.
  const cards = new Map(result.rows.map(card => [String(card._id), card]));
  const products = result.keys.slice(0, limit).map(k => cards.get(String(k._id))).filter(Boolean);
  const last = result.keys.length > limit ? result.keys[limit - 1] : null;
  return { products, offset, total: result.totals[0]?.count || 0,
    nextCursor: last ? last.cardRank + "." + last._id : null };
}

// Share only simultaneous reads of an identical public page. Keep no results
// between requests. A reservation, withdrawal or restock must take effect on
// the next read, even if another shopper just loaded the same page.
const pending = new Map();
async function readCatalogueCards(query, timing = {}) {
  const page = cardPage(query);
  const key = JSON.stringify(page);
  const start = performance.now();
  let work = pending.get(key);
  if (!work) {
    work = queryCards(page);
    if (pending.size < 64) pending.set(key, work);
  }
  let result;
  try {
    result = await work;
  } finally {
    if (pending.get(key) === work) pending.delete(key);
  }
  const read = performance.now();
  timing.catalogue = read - start;
  const products = result.products.map(({ cardRank, summary, ...card }) => ({
    ...customerView(card), id: String(card._id), ...publicReviewSummary(summary),
  }));
  timing.serialize = performance.now() - read;
  return { success: true, view: "cards", ...(result.offset !== undefined ? { offset: result.offset } : {}),
    ...(page.placement ? { placement: page.placement } : {}), count: products.length,
    total: result.total, products, nextCursor: result.nextCursor || null };
}

module.exports = { cardProjection: projection, readCatalogueCards, cardPage, catalogueCardPipeline };
