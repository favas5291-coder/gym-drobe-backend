"use strict";
const { getDiscountedPrice } = require("../orderPricing");
const { getVariantStock } = require("../orderInventory");
const { visible } = require("../partner/storeVisibility");
const Product = require("../../models/Product");
const { invalid } = require("./policy");

const productId = v => typeof v === "string" && /^[a-f\d]{24}$/.test(v);
function watchInput(row) {
  const {topic, productId:id, colour = "", size = "", enabled} = row || {};
  if (!["offers","stock"].includes(topic) || !productId(id) ||
      typeof size !== "string" || size.length > 50 || typeof colour !== "string" ||
      colour.length > 80 || typeof enabled !== "boolean") throw invalid();
  return {topic, productId:id, colour, size};
}
async function products(ids) {
  return Product.find({_id: {$in: ids}, ...visible})
    .select("_id isActive catalogueOnly offerUntil sizes colors variants availabilityOptions variantPrices stock price discount delivery.available")
    .lean();
}
function snapshot(p, w, now) {
  if (!p || p.catalogueOnly || !p.isActive || p.delivery?.available === false ||
      (p.offerUntil && p.offerUntil <= +now)) return null;
  const options = (selected, list) => selected ? [selected] : list?.length ? list : [""];
  const sizes = options(w.size,p.sizes);
  const colours = options(w.colour,p.colors);
  if (sizes.length * colours.length > 400) return null;
  let price = Infinity;
  for (const size of sizes) for (const color of colours) {
    const v = p.variantPrices?.find(x => (x.size || "") === (size || "") && (x.color || "") === (color || ""));
    if (p.variantPrices?.length && !v) continue;
    const value = v?.customerUnitAmount ?? Math.round(getDiscountedPrice(p, size, color) * 100);
    if (Number.isSafeInteger(value) && value > 0 &&
        getVariantStock(p,size || null,color || null) > 0) price = Math.min(price,value);
  }
  return Number.isFinite(price) ? {available:true,price} : {available:false,price:null};
}
module.exports = { productId, watchInput, products, snapshot };
