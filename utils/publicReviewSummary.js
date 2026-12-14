const Review = require("../models/Review");

// A list/detail preview needs the same public rating as the review endpoint,
// but never needs the names, comments or full array to compute it.
function reviewSummaryLookup() {
  return { $lookup: {
    from: Review.collection.name, localField: "_id", foreignField: "product",
    pipeline: [{ $match: { hidden: { $ne: true } } }, { $group: { _id: null, average: { $avg: "$rating" }, count: { $sum: 1 } } }],
    as: "summary",
  } };
}

function publicReviewSummary(summary) {
  return { rating: Math.round((summary[0]?.average || 0) * 10) / 10, reviewCount: summary[0]?.count || 0 };
}

module.exports = { reviewSummaryLookup, publicReviewSummary };
