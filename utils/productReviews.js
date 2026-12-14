const Review = require("../models/Review");

function publicReview(row) {
  return {
    id: String(row._id),
    name: /^[\p{L}\p{M}'-]{1,32}$/u.test(String(row.name || "").split(/\s+/)[0])
      ? row.name.split(/\s+/)[0] : "Customer",
    size: row.size, color: row.color,
    fit: row.fit, comfort: row.comfort, quality: row.quality, value: row.value,
    helpful: row.helpful?.length || 0, hasPhoto: row.hasPhoto === true,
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
    hidden: { $ne: true },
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

  return products.map((product) => {
    const data =
      typeof product.toObject === "function"
        ? product.toObject()
        : product;

    const reviews =
      grouped.get(String(product._id)) || [];

    const rating = reviews.length
      ? Math.round(
          (reviews.reduce(
            (sum, review) => sum + review.rating,
            0,
          ) /
            reviews.length) *
            10,
        ) / 10
      : 0;

    return {
      ...data,
      reviews,
      rating,
      reviewCount: reviews.length,
    };
  });
}

module.exports = {
  publicReview,
  attachReviews,
};
