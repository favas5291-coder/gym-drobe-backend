"use strict";
const { classify } = require("./classification");
function prepare(raw, c) {
  if (!c.repairEnabled || !raw) return raw;
  const { category, subcategory, gender } = classify(raw, c);
  raw = require("./mrp").resolve(raw, c);
  return {
    ...raw,
    category,
    subcategory,
    images: Array.isArray(raw.images)
      ? [...new Set(raw.images.filter(Boolean))]
      : raw.images,
    gender,
  };
}
function statusOnly(v, c) {
  return (
    c.repairEnabled &&
    c.platform === "shopify" &&
    v.stock == null &&
    (typeof v.availability === "boolean" || v.availability === "out_of_stock") &&
    v.id != null
  );
}
module.exports = { classify, prepare, statusOnly };
