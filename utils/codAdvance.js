"use strict";

const { allocateExact } = require("./marketplace/domain");

function hasProductAdvance(items = []) {
  return items.some(item => item.codAdvancePaise != null);
}

// Use the purchased unit terms and the discounted merchandise only. Historical
// orders with no per-unit terms retain their original basket-wide rounding.
function codAdvancePaise(merchandise, items = [], paidLines) {
  if (!hasProductAdvance(items)) return Math.round(merchandise / 10);
  const paid = paidLines || (items.some(item => item.kit)
    ? items.map(item => item.priceAllocation.linePaidPaise)
    : allocateExact(merchandise, items.map(item => Math.round(item.price * 100) * item.quantity)));
  let fixed = 0;
  let percentageBase = 0;
  for (const [index, item] of items.entries()) {
    if (item.codAdvancePaise == null) {
      percentageBase += paid[index];
    } else {
      fixed += Math.min(paid[index], item.codAdvancePaise * item.quantity);
    }
  }
  return fixed + Math.round(percentageBase / 10);
}

module.exports = { codAdvancePaise, hasProductAdvance };
