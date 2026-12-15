"use strict";

// Read-only checks of the public product projection, a size/colour selection
// and the same one-item price and stock functions as checkout. Never reserve,
// contact a supplier, create an order or access a customer record.
const mongoose = require("mongoose");
const Product = require("../../models/Product");
const { visible, customerView } = require("../partner/storeVisibility");
const { getVariantStock, getTotalStock } = require("../orderInventory");
const { getDiscountedPrice, calculateSubtotal } = require("../orderPricing");

const interval = 30 * 60000;
const id = "checkout";
const snapshot = mongoose.model("CheckoutInspection", new mongoose.Schema({
  _id: String, checkedAt: Date, cursor: mongoose.Schema.Types.ObjectId,
  checked: Number, eligible: Number, held: Number, defects: Number,
  failedIds: { type: [String], select: false },
  examples: [{ _id: false, productId: String, name: String, reason: String }],
}, { versionKey: false, strict: "throw" }));

function inspect(row) {
  const card = customerView(row);
  if (card.catalogueOnly) {
    if (card.purchasable !== false || card.stock !== 0) return "Preview exposed for sale";
    return "held";
  }
  if (!card.image && !card.images?.[0] && !card.colorImages?.[0]?.images?.[0])
    return "Missing product photograph";
  if (card.delivery?.available === false) return "held";
  const stock = getTotalStock(card);
  if (!stock) return card.stock > 0 ? "Stock and variants disagree" : "held";
  const sizes = card.sizes?.length ? card.sizes : [null];
  const colors = card.colors?.length ? card.colors : [null];
  if (sizes.length * colors.length > 1024) return "Large variant grid requires review";
  let found = false;
  for (const size of sizes) {
    for (const color of colors) {
      if (!getVariantStock(card, size, color)) continue;
      const price = getDiscountedPrice(card, size, color);
      if (!(price > 0) || !Number.isFinite(price) ||
          calculateSubtotal([{ price, quantity: 1 }]) !== price)
        return "Invalid checkout amount";
      found = true;
    }
  }
  return found ? "eligible" : "No selectable variant for recorded stock";
}

function summarize(rows, now, failedIds) {
  const result = { checkedAt: now, checked: rows.length, eligible: 0, held: 0, defects: 0, examples: [] };
  for (const row of rows) {
    let reason;
    try { reason = inspect(row); }
    catch { reason = "Variant or price could not be read"; }
    if (reason === "eligible" || reason === "held") result[reason]++;
    else {
      result.defects++;
      failedIds?.push(String(row._id));
      if (result.examples.length < 5) result.examples.push({
        productId: String(row._id), name: String(row.name || "Product").slice(0, 100), reason,
      });
    }
  }
  return result;
}

const latest = () => snapshot.findById(id).select("-cursor -_id").maxTimeMS(4000).lean();
async function sample(now) {
  const previous = await snapshot.findById(id).select("+failedIds").maxTimeMS(4000).lean();
  if (previous && now - previous.checkedAt < interval) return { result: previous };
  const read = (after) => Product.find(after ? { ...visible, _id: { $gt: after } } : visible)
    .select("name image images colorImages catalogueOnly previewStatus delivery.available " +
      "price discount sizes colors variants availabilityOptions stock stockStatus variantPrices")
    .sort({ _id: 1 }).limit(128).maxTimeMS(4000).lean();
  let rows = await read(previous?.cursor);
  if (!rows.length && previous?.cursor) rows = await read();
  // Rotating to another page must not erase a previously failing item.
  // Recheck the oldest failures first and retain unchecked IDs for later.
  const cursor = rows.length === 128 ? rows.at(-1)._id : null;
  const selected = new Set(rows.map(row => String(row._id)));
  const pending = (previous?.failedIds || []).filter(id => !selected.has(id));
  if (pending.length) {
    const retry = await Product.find({ ...visible, _id: { $in: pending.splice(0, 128) } })
      .select("name image images colorImages catalogueOnly previewStatus delivery.available " +
        "price discount sizes colors variants availabilityOptions stock stockStatus variantPrices")
      .maxTimeMS(4000).lean();
    rows = rows.concat(retry);
  }
  const result = summarize(rows, now, pending);
  result.defects = pending.length;
  result.failedIds = pending;
  result.cursor = cursor;
  return { result, save: (session) => snapshot.updateOne(
    { _id: id }, { $set: result }, { session, upsert: true, maxTimeMS: 4000 },
  ) };
}

module.exports = { sample, summarize, latest, interval };
