const Review = require("../models/Review");

function publicReview(row) {
  return {
    id: String(row._id),
    userId: String(row.user),
    name: row.name,
    rating: row.rating,
    comment: row.comment,
    verified: row.verified === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function attachReviews(products) {
  // An empty catalogue has no reviews; avoid a second DB round trip.
  if (!products.length) return [];

  const rows = await Review.find({
    product: {
      $in: products.map((product) => product._id),
    },
  })
    .sort({ createdAt: -1 })
    .lean();

  const grouped = new Map();

  for (const row of rows) {
    const key = String(row.product);

    if (!grouped.has(key)) {
      grouped.set(key, []);
    }

    grouped.get(key).push(publicReview(row));
  }

  return products.map(product => withPublicReviews(product, grouped.get(String(product._id)) || []));
}

function withPublicReviews(product, reviews) {
  const data = typeof product.toObject === "function" ? product.toObject() : product;
  const rating = reviews.length
    ? Math.round(reviews.reduce((sum, row) => sum + row.rating, 0) / reviews.length * 10) / 10
    : 0;
  return { ...data, reviews, rating, reviewCount: reviews.length };
}

function publicReviewsLookup() {
  return {
    $lookup: {
      from: Review.collection.name,
      localField: "_id",
      foreignField: "product",
      pipeline: [
        { $sort: { createdAt: -1 } },
        { $project: { user: 1, name: 1, rating: 1, comment: 1, verified: 1, createdAt: 1, updatedAt: 1 } },
      ],
      as: "reviews",
    },
  };
}

module.exports = {
  publicReview,
  publicReviewsLookup,
  withPublicReviews,
  attachReviews,
};
