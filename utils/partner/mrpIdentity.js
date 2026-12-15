"use strict";

// Some suppliers put internal codes in "barcode". Only an actual GTIN in
// the catalogue can constrain a page's GTIN. It never replaces the SKU,
// variant, URL or option checks. Compare equivalent GTIN-14 representations.
const fields = ["barcode", "ean", "gtin", "gtin8", "gtin12", "gtin13", "gtin14"];
function identifiers(item) {
  return fields.map(field => item[field]).filter(v => v != null && v !== "");
}
function gtin(value) {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) return;
  const text = String(value).trim();
  if (text.length >= 8 && text.length <= 14 && /[1-9]/.test(text) && require("../marketing/feed").validGtin(text))
    return text.padStart(14, "0");
}
function gtins(item) {
  return [...new Set(identifiers(item).map(gtin).filter(Boolean))].sort();
}
function conflictingGtin(variant, ...records) {
  const ids = gtins(variant);
  if (ids.length !== 1) return ids.length > 1;
  return records.some(item => identifiers(item).some(value => gtin(value) !== ids[0]));
}
module.exports = { gtins, conflictingGtin };
