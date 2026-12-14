"use strict";
const router = require("express").Router();
const { protect, adminOnly } = require("../middleware/authMiddleware");
const { Listing } = require("../models/PartnerImport");
const Product = require("../models/Product");
const { review } = require("../utils/partner/catalogueReview");
router.get("/", protect, adminOnly, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const [rows, examples] = await Promise.all([
      Listing.aggregate([
        { $sort: { _id: -1 } },
        { $limit: 3000 },
        {
          $match: {
            discontinued: { $ne: true },
            publicationState: { $nin: ["protected", "excluded"] },
          },
        },
        {
          $project: {
            name: "$source.name",
            category: "$source.category",
            brand: "$source.brand",
            connection: 1,
            needsCategory: {
              $regexMatch: {
                input: { $ifNull: ["$problem", ""] },
                regex: "category",
                options: "i",
              },
            },
            amount: { $arrayElemAt: ["$pricingDetails.sellingPaise", 0] },
          },
        },
      ]),
      Product.find({ isActive: true, partnerListing: null })
        .select("name category")
        .limit(2000)
        .lean(),
    ]);
    res.json({ success: true, ...review(rows, examples) });
  } catch {
    res
      .status(503)
      .json({
        success: false,
        message: "Catalogue checks are temporarily unavailable.",
      });
  }
});
module.exports = router;
