"use strict";
const { plain } = require("./product");

const tuple = ({ size, color }) => JSON.stringify([size || "", color || ""]);
const key = v => {
  if (v.id != null && v.id !== "") return "id:" + String(v.id);
  if (v.sku) return "sku:" + plain(v.sku, 100).toUpperCase();
  return "option:" + tuple(v);
};

// Bind a quantity/allowance to the labels on the *last applied* snapshot.
// A later rejected source response can overwrite listing.source.
function identities(raw) {
  if (!Array.isArray(raw?.variants)) return [];
  return raw.variants.map(v => ({
    key: key(v), size: plain(v.size, 50), color: plain(v.color, 80),
    sku: plain(v.sku, 100).toUpperCase(),
  }));
}

function stockAt(fields, { color, size }) {
  if (color) return fields.variants?.[color]?.[size || "default"] ?? 0;
  if (size) return fields.variants?.[size] ?? 0;
  return fields.stock;
}

// All matching is local to a single reciprocal supplier/product link.
// Never use variant order, the closest colour, or the first size as a key.
function reconcileStock(fields, previous, actual, options = {}) {
  if (!actual) return;
  const old = previous?.identities || identities(options.prior);
  const byId = new Map(old.map(v => [v.key, v]));
  const byLabel = new Map(old.map(v => [tuple(v), v]));
  const current = options.identities || [];
  const priorAllowances = new Map((actual.availabilityOptions || []).map(v => [tuple(v), v]));
  const allowances = new Map((fields.availabilityOptions || []).map(v => [tuple(v), v]));
  // A cancellation restores by the original selection. Never drop or move
  // that selection while its one-unit allowance is committed locally.
  if (options.statusSales) {
    for (const [label, slot] of priorAllowances) {
      if (slot.available && slot.remaining === 0 && !allowances.has(label))
        throw Object.assign(Error("A committed option changed. Check its size and colour before updating stock."),
          { code: "VARIANT_IDENTITY" });
    }
  }
  let total = 0;
  for (const [i, variant] of fields.variantPrices.entries()) {
    const id = current[i];
    const matched = id && byId.get(id.key);
    const sameLabel = byLabel.get(tuple(variant));
    const correction = matched && options.correctedCopies?.get(id.key);
    const corrected = correction && correction.from === matched.sku && correction.to === id.sku &&
      tuple(matched) === tuple(id) && tuple(id) === tuple(variant);
    if (id && ((sameLabel && sameLabel.key !== id.key) ||
        (matched?.sku && matched.sku !== id.sku && !corrected)))
      throw Object.assign(Error("Variant identity changed. Verify the source ID, SKU and options."),
        { code: "VARIANT_IDENTITY" });
    const oldSlot = matched || variant;
    const prior = priorAllowances.get(tuple(oldSlot));
    const allowance = allowances.get(tuple(variant));
    const outstanding = previous
      ? Math.max(0, stockAt(previous, oldSlot) - stockAt(actual, oldSlot))
      : 0;
    const consumed = options.statusSales && prior?.available && prior.remaining === 0;
    if (allowance) {
      // A second positive reading cannot release a locally committed unit.
      if (consumed || outstanding) allowance.remaining = 0;
      continue;
    }
    const available = Math.max(0, stockAt(fields, variant) - outstanding - (consumed ? 1 : 0));
    const { color, size } = variant;
    if (color) fields.variants[color][size || "default"] = available;
    else if (size) fields.variants[size] = available;
    total += available;
  }
  fields.stock = total;
}

// A transition records storefront orderability after local deductions.
// Payment still validates the exact live variant and stock independently.
function orderable(p) {
  return p?.isActive === true && !p.catalogueOnly && p.price > 0 &&
    p.delivery?.available !== false && p.stockStatus !== "out-of-stock" &&
    (p.stock > 0 || !!p.availabilityOptions?.some(v => v.available && v.remaining === 1));
}
function transition(wasOrderable, current, mayRecover) {
  const available = orderable(current);
  if (wasOrderable && !available) return "purchase-paused";
  if (!wasOrderable && available && mayRecover) return "purchase-recovered";
}
module.exports = { identities, reconcileStock, orderable, transition, stockAt, tuple };
