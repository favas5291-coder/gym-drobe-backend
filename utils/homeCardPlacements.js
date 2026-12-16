const Product = require("../models/Product");
const { reviewSummaryLookup } = require("./publicReviewSummary");

// Match the storefront's saved-category department rules, in priority order.
// PCRE's ASCII boundary here treats punctuation (including underscores) as a
// separator, just like the storefront's category normalization.
const departments = [
  ["hydration", "hydration|bottles?|shakers?|tumblers?|flasks?"],
  ["shoes", "shoes?|footwear|sneakers?|trainers?"],
  ["supplements", "supplements?|nutrition|proteins?|whey|creatine|gainers?|bcaa|eaa|amino|electrolytes?|vitamins?|multivitamins?|omega3?|fish *oil|pre *workout|post *workout|energy bars?|meal replacements?"],
  ["accessories", "accessories|accessory|bags?|duffels?|duffles?|backpacks?|socks?|towels?|headphones?|earphones?|earbuds?|gloves?|belts?|straps?|wraps?|bands?|mats?|ropes?|rollers?|deodorants?|antiperspirants?|personal care|grooming"],
  ["workout", "workout|clothes|clothing|apparel|activewear|sportswear|gym wear|t *shirts?|tees?|shirts?|compression|pants?|joggers?|shorts?|leggings?|bras?|tights?|tanks?|vests?|hoodies?|sweatshirts?|tracksuits?"],
];

const departmentExpression = { $switch: {
  branches: departments.map(([name, words]) => {
    const pattern = words.replaceAll(" *", "[^a-z0-9]*").replaceAll(" ", "[^a-z0-9]+");
    return {
      case: { $regexMatch: { input: { $ifNull: ["$category", ""] }, regex: "(?:^|[^a-z0-9])(?:" + pattern + ")(?:$|[^a-z0-9])", options: "i" } },
      then: name,
    };
  }),
  default: "",
} };
const leadDepartments = ["workout", "shoes", "accessories", "hydration", "supplements"];
const caps = { home: 8, categories: 12 };
const ids = { $project: { _id: 1 } };

// Rank eligible stock the same way on the home page and paginated cards.
// A supplier's one-unit allowance is independent of a counted stock level.
const available = { $and: [
  { $ne: ["$catalogueOnly", true] }, { $ne: ["$delivery.available", false] },
  { $isNumber: "$price" }, { $gt: ["$price", 0] }, { $ne: ["$stockStatus", "out-of-stock"] },
  { $or: [
    { $gt: ["$stock", 0] },
    { $anyElementTrue: [{ $map: {
      input: { $ifNull: ["$availabilityOptions", []] }, as: "slot",
      in: { $and: [{ $eq: ["$$slot.available", true] }, { $eq: ["$$slot.remaining", 1] }] },
    } }] },
  ] },
] };

function firstCategories(match) {
  return [
    { $match: { ...match, category: { $type: "string", $ne: "" } } },
    { $group: { _id: "$category", id: { $first: "$_id" } } },
    { $sort: { id: 1 } }, { $limit: 4 },
  ];
}

function homePlacementPipeline(placement, projection) {
  const home = placement === "home";
  const buckets = home ? {
    first: [{ $limit: 8 }, ids],
    best: [{ $match: { best: true } }, { $limit: 4 }, ids],
    fresh: [{ $match: { fresh: true } }, { $sort: { publication: -1, _id: 1 } }, { $limit: 4 }, ids],
    representatives: [{ $group: { _id: "$department", id: { $first: "$_id" } } }],
  } : {
    women: firstCategories({ gender: "women" }),
    men: firstCategories({ gender: "men" }),
    essentials: firstCategories({ department: { $in: ["accessories", "hydration"] } }),
  };
  const candidateIds = home ? ["$first._id", "$best._id", "$fresh._id", "$representatives.id"]
    : ["$women.id", "$men.id", "$essentials.id"];
  return [
    { $match: { isActive: true, name: { $type: "string", $ne: "" }, $expr: available } },
    { $sort: { _id: 1 } },
    { $project: {
      category: 1, department: departmentExpression, gender: { $toLower: "$gender" },
      best: "$isBestSeller", fresh: { $ifNull: ["$isNewArrival", "$isNew"] },
      publication: { $ifNull: ["$publishedAt", "$createdAt"] },
    } },
    { $facet: { totals: [{ $count: "count" }], ...buckets } },
    // Keep large gallery fields out of the sort/group, and only fetch card
    // fields and numeric review aggregates for a bounded set of candidates.
    { $set: { candidateIds: { $setUnion: candidateIds } } },
    { $lookup: { from: Product.collection.name, localField: "candidateIds", foreignField: "_id",
      pipeline: [{ $project: projection }, reviewSummaryLookup()], as: "rows" } },
  ];
}

function placedRows(result, placement, limit) {
  const cards = new Map(result.rows.map(card => [String(card._id), card]));
  const unique = items => [...new Set(items.filter(Boolean).map(String))];
  let ordered;
  if (placement === "home") {
    const first = result.first.map(p => p._id);
    const best = result.best.map(p => p._id);
    const fresh = new Set(result.fresh.map(p => String(p._id)));
    const reps = new Map(result.representatives.map(p => [p._id, p.id]));
    const varied = unique([...leadDepartments.map(name => reps.get(name)), ...first]);
    const distinct = varied.filter(id => !fresh.has(id)).slice(0, 4);
    const lead = best.length ? best : distinct.length ? distinct : [...fresh];
    ordered = unique([...lead, ...first]);
  } else {
    ordered = unique([...result.women, ...result.men, ...result.essentials].map(row => row.id)).sort();
  }
  return ordered.slice(0, limit).map(id => cards.get(id));
}

module.exports = { available, caps, homePlacementPipeline, placedRows };
