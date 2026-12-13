"use strict";

// A store accepting an order does not prove it can dispatch an item now.
const preorder = /^(?:.*\/)?pre[-_ ]?order$/i;
const backorder = /^(?:.*\/)?(?:on)?back[-_ ]?order$/i;
function restriction(v = {}, product = {}) {
  if (["preorder", "backorder", "unknown"].includes(v.stockRestriction)) return v.stockRestriction;
  const flags = [v, product];
  const values = flags.flatMap(x => [x.stock_status, x.availability, x.inventory_status, x.purchase_option,
    ...(Array.isArray(x.tags) ? x.tags : typeof x.tags === "string" ? x.tags.split(/,\s*/) : [])]);
  if (flags.some(x => x.preorder === true || x.pre_order === true || x.is_preorder === true || x.is_pre_order === true || x.preOrder === true) ||
      values.some(value => preorder.test(value))) return "preorder";
  if (flags.some(x => x.backorder === true || x.on_backorder === true || x.backordered === true) ||
      values.some(value => backorder.test(value))) return "backorder";
  if (String(v.inventory_policy ?? v.inventoryPolicy).toLowerCase() === "continue" && v.available !== false) {
    const qty = v.inventory_quantity ?? v.inventoryQuantity ?? v.stock;
    if (qty == null || !/^-?\d+$/.test(String(qty))) return "unknown";
    if (Number(qty) <= 0) return "backorder";
  }
}
function guard(v, product) {
  const state = restriction(v, product);
  return state ? { stockRestriction: state, availability: false } : {};
}
module.exports = { restriction, guard };
