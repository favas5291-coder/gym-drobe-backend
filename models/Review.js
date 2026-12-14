const mongoose = require("mongoose");

const reviewSchema = new mongoose.Schema(
  {
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
      validate: Number.isInteger,
    },
    comment: {
      type: String,
      required: true,
      trim: true,
      minlength: 5,
      maxlength: 1500,
    },
    size: String,
    color: String,
    fit: { type: String, enum: ["Small", "True to size", "Large", ""] },
    comfort: { type: Number, min: 1, max: 5, validate: Number.isInteger },
    quality: { type: Number, min: 1, max: 5, validate: Number.isInteger },
    value: { type: Number, min: 1, max: 5, validate: Number.isInteger },
    helpful: [mongoose.Schema.Types.ObjectId],
    reports: { type: [mongoose.Schema.Types.ObjectId], select: false },
    hidden: Boolean,
    photo: { type: Buffer, select: false },
    hasPhoto: Boolean,
    verified: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true },
);

reviewSchema.index(
  { product: 1, user: 1 },
  { unique: true },
);

reviewSchema.index({ product: 1, createdAt: -1 });

module.exports = mongoose.model("Review", reviewSchema);