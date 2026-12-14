const { visible, customerView } = require("./partner/storeVisibility");
const { Types } = require("mongoose");
const Product = require("../models/Product");
const { reviewSummaryLookup, publicReviewSummary } = require("./publicReviewSummary");

const { caps, homePlacementPipeline, placedRows } = require("./homeCardPlacements");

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
  // Product validation and all stock mutations maintain stock as the sum of
  // variant quantities. Match the grid's in-stock first, then featured sort.
  const available = { $and: [{ $ne:["$catalogueOnly",true] }, { $or: [{ $gt: ["$stock", 0] }, { $in: [1, { $ifNull: ["$availabilityOptions.remaining", []] }] }] }, { $ne: ["$stockStatus", "out-of-stock"] }] };
  const stages = [
    { $set: { cardRank: { $add: [{ $cond: [available, 2, 0] }, { $cond: ["$isFeatured", 1, 0] }] } } },
  ];
  if (cursor) stages.push({ $match: { $or: [
    { cardRank: { $lt: cursor.rank } }, { cardRank: cursor.rank, _id: { $gt: cursor.id } },
  ] } });
  stages.push(
    { $sort: { cardRank: -1, _id: 1 } }, { $limit: offset + limit + 1 },
    ...(offset ? [{ $skip: offset }] : []),
    { $project: projection },
    // Ratings live in the separate reviews collection. Aggregate only the
    // requested rows' numeric summaries, using Review's product index.
    reviewSummaryLookup(),
  );
  return [{ $match: match }, { $facet: { totals: [{ $count: "count" }], rows: stages } }];
}

async function readCatalogueCards(query) {
  const page = cardPage(query);
  const [result] = page.placement
    ? await Product.aggregate(homePlacementPipeline(page.placement, projection))
    : await Product.aggregate(catalogueCardPipeline(page)).collation({ locale: "en", strength: 2 });
  const { totals } = result;
  // A bookmarked last page may have shrunk. Clamp once, without walking all
  // earlier cursors or fetching their galleries and ratings over the wire.
  const count = totals[0]?.count || 0;
  if (page.offset && page.offset >= count && count) {
    page.offset = Math.floor((count - 1) / page.limit) * page.limit;
    const [lastPage] = await Product.aggregate(catalogueCardPipeline(page)).collation({ locale: "en", strength: 2 });
    result.rows = lastPage.rows;
  }
  const rows = page.placement ? placedRows(result, page.placement, page.limit) : result.rows;
  const more = rows.length > page.limit;
  if (more) rows.pop();
  const last = rows.at(-1);
  const nextCursor = more ? last.cardRank + "." + last._id : null;
  const products = rows.map(({ cardRank, summary, ...card }) => ({
    ...customerView(card), id: String(card._id), ...publicReviewSummary(summary),
  }));
  return { success: true, view: "cards", ...(page.offset !== undefined ? { offset: page.offset } : {}), ...(page.placement ? { placement: page.placement } : {}), count: products.length, total: totals[0]?.count || 0, products, nextCursor };
}

module.exports = { cardProjection: projection, readCatalogueCards, cardPage, catalogueCardPipeline };
