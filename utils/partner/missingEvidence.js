"use strict";

const Papa = require("papaparse");
const feed = require("./mrpFeed");
const mrp = require("./mrp");
const { plain } = require("./product");
const { validGtin } = require("../marketing/feed");

// The importer accepts p_ and v_ keys as text, preserving long identifiers
// and leading zeros in common spreadsheet editors. Never output formulas.
const formula = /^[\s\u200b\ufeff]*[=+@\-＝＋－＠]/u;
const safe = (text) => formula.test(text) ? "'" + text : text;
const tooLarge = () => Object.assign(
  Error("This catalogue exceeds one supplier file. Use a connected supplier feed."),
  { status: 413 },
);

function packet(source, rows, { excluded = 0, incomplete = 0, barcodes = false } = {}) {
  const brand = plain(source.brand || source.name || new URL(source.origin).hostname);
  const includeBarcode = barcodes && rows.some(row => row.variants.some(v => v.barcode));
  const headings = [
    "Brand", "Product ID", "Variant ID", "SKU", "Product",
    "Colour", "Size", "URL", ...(includeBarcode ? ["Barcode"] : []), "Currency", "MRP",
  ];
  const lines = [];
  const shared = [];
  const warnings = [];
  let products = 0, missingLinks = 0, omittedBarcodes = 0;
  for (const product of rows) {
    const before = lines.length;
    for (const variant of product.variants) {
      const key = variant.key === "v_undefined" ? "" : variant.key;
      // Changing a formula-like SKU would invalidate an exact match. Leave
      // that row for review instead of silently emitting a different SKU.
      if (formula.test(variant.sku) ||
          (!key && !variant.sku && (variant.color || variant.size))) {
        excluded++;
        continue;
      }
      if (!product.url) missingLinks++;
      const barcode = includeBarcode && validGtin(variant.barcode) ? variant.barcode : "";
      if (barcodes && variant.barcode != null && !barcode) omittedBarcodes++;
      lines.push([
        safe(brand), product.key, key, variant.sku, safe(product.name),
        safe(variant.color), safe(variant.size), product.url,
        ...(includeBarcode ? [barcode] : []), "INR", "",
      ]);
      if (lines.length > 50000) throw tooLarge();
    }
    const added = lines.length - before;
    if (added) products++;
    if (added > 1 && added === product.expectedOptions && product.url &&
        /^p_[A-Za-z0-9_:/-]{1,180}$/.test(product.key)) {
      shared.push([product.key, product.url, "INR", ""]);
    }
  }

  const csv = Papa.unparse([headings, ...lines], { newline: "\r\n" });
  if (Buffer.byteLength(csv) > 5000000) throw tooLarge();
  // Exercise the actual incoming file parser, including blank prices.
  // Never invent amounts to make an empty template pass price validation.
  const decoded = feed.decode(Buffer.from(csv), "text/csv");
  if (decoded.length !== lines.length || decoded.some((record, i) =>
    headings.some((h, j) => record[h] !== lines[i][j]) ||
    feed.normalize(record, source.origin, false, source.platform) !== null
  )) throw Error("Supplier template validation failed.");

  if (incomplete) warnings.push(incomplete + " product records lack a complete option list.");
  if (excluded) warnings.push(excluded + " options need identity or evidence review and were omitted.");
  if (missingLinks) warnings.push(missingLinks + " options lack a safe public product link.");
  if (omittedBarcodes)
    warnings.push("Invalid or ambiguous barcodes omitted · " + omittedBarcodes + ". Use the supplied IDs.");
  if (source.lastError)
    warnings.push("The latest catalogue check was incomplete. This file uses the available records.");
  if (source.mrpPolicy?.mode === "feed" && mrp.current(source.mrpPolicy) && !source.mrpBook)
    warnings.push("The approved feed could not be verified recently. Refresh it before contacting the supplier.");
  if (!lines.length) warnings.push("No missing MRPs with safe, unique identifiers were found.");
  const draft = lines.length ? [
    "Subject — Indian maximum retail prices for " + brand,
    "",
    "Hello " + brand + " team,",
    "",
    "Could you confirm the current manufacturer-declared Indian MRP, including all taxes, for the " +
      lines.length + " options in the attached CSV?",
    "",
    "Please fill only the MRP column in INR, one amount per option. Keep the identifiers unchanged. " +
      "Leave a cell blank if the MRP cannot be confirmed. Please exclude sale prices, coupons and instalments.",
    ...(includeBarcode ? ["Import SKU and Barcode as text so leading zeros stay intact."] : []),
    "",
    "Please include an official price list or a link to the supporting documentation, " +
      "its effective date and any expiry date. Let us know if an option has been discontinued.",
    "",
    "Thank you,",
    "GymDrobe",
  ].join("\n") : "";
  // This form requires an explicit all-option declaration. Never
  // prefill it with a comparison price, or borrow one size's MRP.
  let groupRequest;
  if (shared.length && !incomplete) {
    const text = Papa.unparse([["Product ID", "URL", "Currency", "MRP for all variants (INR)"], ...shared],
      { newline: "\r\n" });
    if (Buffer.byteLength(text) <= 5000000) {
      groupRequest = { count: shared.length, csv: text };
    }
  }
  return {
    ...(groupRequest ? { groupRequest } : {}),
    filename: "gymdrobe-" + String(source._id) + "-missing-mrp.csv",
    csv, draft, count: lines.length, products, excluded, warnings,
  };
}
module.exports = { packet };
