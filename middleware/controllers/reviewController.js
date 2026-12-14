const mongoose = require("mongoose");

const Product = require("../../models/Product");
const Order = require("../../models/Order");
const Review = require("../../models/Review");

const {
  publicReview,
} = require("../../utils/productReviews");

// ======================================================
// FIND ACTIVE PRODUCT
// Supports MongoDB ID, legacy numeric ID, and slug.
// ======================================================

async function findProduct(identifier, readOnly = false) {
  const text = String(identifier || "").trim();

  if (!text) {
    return null;
  }

  const conditions = [
    { slug: text.toLowerCase() },
  ];

  if (mongoose.Types.ObjectId.isValid(text)) {
    conditions.push({ _id: text });
  }

  const legacyId = Number(text);

  if (
    Number.isSafeInteger(legacyId) &&
    legacyId > 0
  ) {
    conditions.push({ legacyId });
  }

  return Product.findOne({
    $and: [
      readOnly ? require("../../utils/partner/storeVisibility").visible :
        { isActive: true, catalogueOnly: { $ne: true } },
      { $or: conditions },
    ],
  }).select("_id partnerListing");
}

// ======================================================
// ERROR RESPONSE
// ======================================================

function sendReviewError(res, error) {
  console.error(
    "Review request failed:",
    error.name,
  );

  if (error.name === "ValidationError") {
    return res.status(400).json({
      success: false,
      message:
        "Choose a rating from 1 to 5 and write a review of 5–1500 characters.",
    });
  }

  return res.status(500).json({
    success: false,
    message:
      "Unable to complete your review request. Please try again.",
  });
}

// ======================================================
// PUBLIC — GET PRODUCT REVIEWS
// ======================================================

async function getReviews(req, res) {
  try {
    const product = await findProduct(
      req.params.id, true,
    );

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    const page = Number(req.query?.brandPage);
    const [reviews, brand] = await Promise.all([
      Review.find({ product: product._id, hidden: { $ne: true } })
        .sort({ createdAt: -1 }).lean(),
      require("../../utils/reviewImports").forProduct(product,
        Number.isInteger(page) && page > 0 && page < 100000 ? page : 1,
        req.query?.photos === "1").catch(() => null),
    ]);
    const viewer = String(req.user?._id || "");
    res.set("Cache-Control", "private, no-store");

    return res.status(200).json({
      success: true,
      reviews: reviews.map(publicReview),
      brand,
      ...(viewer ? {
        ownReviewId: reviews.find(r => String(r.user) === viewer)?._id || null,
        helpfulIds: reviews.filter(r => r.helpful?.some(id => String(id) === viewer)).map(r => r._id),
      } : {}),
    });
  } catch (error) {
    return sendReviewError(res, error);
  }
}

// ======================================================
// AUTHENTICATED — CREATE OR UPDATE OWN REVIEW
// One review per account and product.
// ======================================================

async function saveReview(req, res) {
  try {
    if (!req.user?._id) {
      return res.status(401).json({
        success: false,
        message:
          "Please sign in to write a review.",
      });
    }

    const rating = req.body?.rating;

    const comment =
      typeof req.body?.comment === "string"
        ? req.body.comment.trim()
        : "";

    if (
      !Number.isInteger(rating) ||
      rating < 1 ||
      rating > 5 ||
      comment.length < 5 ||
      comment.length > 1500
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Choose a rating from 1 to 5 and write a review of 5–1500 characters.",
      });
    }

    const product = await findProduct(
      req.params.id,
    );

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    // The server checks purchase verification.
    // Client-supplied verified/user/name fields are ignored.
    const deliveredOrder = await Order.findOne({
      user: req.user._id,
      status: "delivered",
      "metadata.demo": false,
      "items.product": product._id,
    }).sort({ createdAt: -1 }).select("items.product items.selectedSize items.selectedColor").lean();
    const item = deliveredOrder?.items.find(line => String(line.product) === String(product._id));
    if (!item) return res.status(403).json({ message: "You can review this item after delivery." });
    if (/(?:\d[ ().+-]*){9}|\S+@\S+/.test(comment)) {
      return res.status(400).json({ message: "Please remove personal contact information." });
    }
    const feedback = {};
    for (const key of ["comfort", "quality", "value"]) {
      const value = req.body[key];
      if (value == null || value === "") continue;
      if (!Number.isInteger(value) || value < 1 || value > 5)
        return res.status(400).json({ message: "Choose scores from 1 to 5." });
      feedback[key] = value;
    }
    if (req.body.fit && !["Small", "True to size", "Large"].includes(req.body.fit))
      return res.status(400).json({ message: "Choose a valid fit." });
    if (req.body.photo != null) {
      try {
        feedback.photo = await require("../../utils/reviewPhoto")(req.body.photo);
        feedback.hasPhoto = !!feedback.photo;
      } catch {
        return res.status(400).json({ message: "Choose a JPEG, PNG or WebP photo under 650 KB." });
      }
    }

    const filter = {
      product: product._id,
      user: req.user._id,
      hidden: { $ne: true },
    };

    const changes = {
      name: String(
        req.user.name || "Customer",
      )
        .trim()
        .slice(0, 100) || "Customer",

      rating,
      comment,
      ...feedback, fit: req.body.fit || "",
      size: item.selectedSize, color: item.selectedColor,
      verified: true,
    };

    let review;

    try {
      review = await Review.findOneAndUpdate(
        filter,
        { $set: changes },
        {
          upsert: true,
          returnDocument: "after",
          runValidators: true,
          setDefaultsOnInsert: true,
        },
      );
    } catch (error) {
      // If simultaneous submissions hit the unique index,
      // update the review created by the first request.
      if (error.code !== 11000) {
        throw error;
      }

      review = await Review.findOneAndUpdate(
        filter,
        { $set: changes },
        {
          returnDocument: "after",
          runValidators: true,
        },
      );
    }

    if (!review) {
      return res.status(409).json({
        success: false,
        message:
          "Your review changed during this request. Please try again.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Your review was saved.",
      review: publicReview(review),
    });
  } catch (error) {
    return sendReviewError(res, error);
  }
}

// ======================================================
// AUTHENTICATED — DELETE OWN REVIEW
// ======================================================

async function deleteReview(req, res) {
  try {
    if (!req.user?._id) {
      return res.status(401).json({
        success: false,
        message:
          "Please sign in to manage your review.",
      });
    }

    const product = await findProduct(
      req.params.id,
    );

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found.",
      });
    }

    await Review.deleteOne({
      product: product._id,
      user: req.user._id,
    });

    return res.status(200).json({
      success: true,
      message: "Your review was removed.",
    });
  } catch (error) {
    return sendReviewError(res, error);
  }
}

// ======================================================
// EXPORTS
// ======================================================

async function reviewAction(req, res) {
  try {
    const { reviewId, id } = req.params;
    if (!mongoose.isObjectIdOrHexString(reviewId)) return res.sendStatus(404);
    const product = await findProduct(id, true);
    if (!product) return res.sendStatus(404);
    const filter = { _id: reviewId, product: product._id, hidden: { $ne: true } };
    if (req.method === "GET") {
      const row = await Review.findOne(filter).select("+photo").exec();
      if (!row?.photo?.length) return res.sendStatus(404);
      return res.set("Cache-Control", "private, no-store").type("image/webp").send(Buffer.from(row.photo));
    }
    const action = req.body?.action;
    if (!["helpful", "undo", "report"].includes(action)) return res.sendStatus(400);
    const update = action === "report" ? { $addToSet: { reports: req.user._id } }
      : { [action === "undo" ? "$pull" : "$addToSet"]: { helpful: req.user._id } };
    const result = await Review.findOneAndUpdate({ ...filter, user: { $ne: req.user._id } },
      update, { returnDocument: "after", timestamps: false }).select("_id helpful");
    if (!result) return res.sendStatus(404);
    return res.json({ success: true, helpful: result.helpful.length });
  } catch (error) { return sendReviewError(res, error); }
}

async function moderate(req, res) {
  try {
    res.set("Cache-Control", "private, no-store");
    if (req.method === "GET") {
      const rows = await Review.find({ "reports.0": { $exists: true } })
        .sort({ createdAt: 1 }).limit(50).lean();
      return res.json({ reviews: rows.map(row => ({ ...publicReview(row), product: row.product })) });
    }
    if (!mongoose.isObjectIdOrHexString(req.params.reviewId) || typeof req.body?.hide !== "boolean")
      return res.sendStatus(400);
    const result = await Review.updateOne({ _id: req.params.reviewId },
      { $set: { hidden: req.body.hide, reports: [] } });
    if (!result.matchedCount) return res.sendStatus(404);
    return res.json({ success: true });
  } catch (error) { return sendReviewError(res, error); }
}

module.exports = {
  reviewAction, moderate,
  getReviews,
  saveReview,
  deleteReview,
};