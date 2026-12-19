"use strict";

// Isolated offline Google free-listing review. No server route, credentials or writes to the store.
const { readFileSync, writeFileSync } = require("node:fs");
const { isDeepStrictEqual } = require("node:util");
const { catalogVariants, text, siteOrigin } = require("../utils/marketing/rules");
const { getDiscountedPrice } = require("../utils/orderPricing");
const { getTotalStock } = require("../utils/orderInventory");

const SHOP = "https://www.gymdrobe.com";
const MAX_AGE = 15 * 60 * 1000;
const AD_EXCLUSIONS = ["Shopping_ads", "Display_ads", "Local_inventory_ads"]
  .map(value => "<g:excluded_destination>" + value + "</g:excluded_destination>").join("");

function requireCheck(ok, reason) {
  if (!ok) throw new Error(reason);
}

function productOffers(p, now) {
  const f = p.fulfillment;
  requireCheck(p.isActive === true && !p.catalogueOnly && !p.partnerArchived &&
    !p.partnerListing && !p.marketplaceAccount && !p.marketplaceListing &&
    !p.availabilityOptions?.length && p.purchasable !== false, "visibility");
  requireCheck(f?.stockSource === "gymdrobe" && f.dispatchBy === "gymdrobe" &&
    p.delivery?.available === true && Number.isInteger(f.preparationDaysMin) &&
    Number.isInteger(f.preparationDaysMax) && f.preparationDaysMin >= 0 &&
    f.preparationDaysMin <= f.preparationDaysMax && f.preparationDaysMax <= 365, "dispatch");
  requireCheck(["yes", "no"].includes(p.returnsEligible) || text(p.returnPolicy), "returns");
  requireCheck(!p.offerStarted || p.offerStarted <= now, "future sale");
  requireCheck(!p.offerUntil || p.offerUntil > now + MAX_AGE, "expiring sale");
  requireCheck((!p.optionLabels?.size || p.optionLabels.size === "Size") &&
    (!p.optionLabels?.color || p.optionLabels.color === "Colour"), "non-standard options");
  requireCheck(Number.isSafeInteger(p.stock) && p.stock > 0 && getTotalStock(p) === p.stock, "inventory");
  requireCheck(Number.isFinite(p.price) && p.price > 0 && Number.isFinite(p.discount ?? 0) &&
    (p.discount ?? 0) >= 0 && (p.discount ?? 0) < 100, "pricing");

  const brand = text(p.brand, 101);
  const description = text(p.description, 5001);
  const name = text(p.name, 151);
  requireCheck(name && brand && brand.length <= 70 && description && description.length <= 5000, "copy");
  const variants = catalogVariants(p).filter(v => v.quantity > 0);
  requireCheck(variants.length > 0, "inventory");
  return variants.map(v => {
    const { id, link, image_link, size, color, pricePaise } = v;
    requireCheck(image_link && [...new URL(image_link).searchParams].every(([key, value]) =>
      ["width", "height", "v", "w", "h", "q"].includes(key) && /^\d{1,16}$/.test(value)), "image");
    const title = [name, color, size].filter(Boolean).join(" · ");
    requireCheck(title.length <= 150, "title");
    requireCheck(Number.isSafeInteger(pricePaise) && pricePaise > 0 &&
      Math.round(getDiscountedPrice(p, size, color) * 100) === pricePaise, "price");
    if (p.variantPrices?.length) {
      const rows = p.variantPrices.filter(row => (row.size || null) === size && (row.color || null) === color);
      requireCheck(rows.length === 1 && rows[0].taxInclusive === true &&
        (rows[0].mrpUnitAmount == null || (Number.isSafeInteger(rows[0].mrpUnitAmount) &&
          rows[0].mrpUnitAmount >= pricePaise)), "variant price");
    }
    const offer = {
      id, title, description, link, image_link, brand, availability: "in_stock",
      price: (pricePaise / 100).toFixed(2) + " INR",
      ...(size || color ? { item_group_id: v.item_group_id, item_group_title: name } : {}),
      ...(size ? { size } : {}), ...(color ? { color } : {}),
    };
    const policy = {
      preparationDays: [f.preparationDaysMin, f.preparationDaysMax],
      returns: text(p.returnPolicy, 2000), eligible: text(p.returnsEligible),
      actions: p.returnRequestTypes?.filter(t => ["return", "exchange"].includes(t)) ?? [],
      windowDays: Number.isInteger(p.returnWindowDays) ? p.returnWindowDays : null,
      conditions: text(p.returnConditions, 2000),
    };
    return {
      offer, policy, approved: false, mediaRightsConfirmed: false, checkoutConfirmed: false,
      condition: "", family: "", gender: "", age_group: "", gtin: "", mpn: "",
    };
  });
}

function review(snapshot, now = Date.now()) {
  requireCheck(siteOrigin() === SHOP, "Use only the canonical GymDrobe storefront.");
  const time = Date.parse(snapshot.capturedAt);
  requireCheck(typeof snapshot.capturedAt === "string" && time <= now &&
    now - time <= MAX_AGE, "Refresh the inventory snapshot.");
  requireCheck(Array.isArray(snapshot.products) && snapshot.products.length <= 5000, "Invalid snapshot.");
  const entries = [];
  const held = {};
  const ids = new Set();
  for (const p of snapshot.products) {
    let rows;
    try { rows = productOffers(p, now); }
    catch (error) {
      const reason = /^[a-z -]{1,25}$/.test(error.message) ? error.message : "invalid product";
      held[reason] = (held[reason] ?? 0) + 1;
      continue;
    }
    for (const row of rows) {
      requireCheck(!ids.has(row.offer.id), "Duplicate offer ID.");
      ids.add(row.offer.id);
      entries.push(row);
    }
  }
  return {
    capturedAt: snapshot.capturedAt, indiaShippingAndReturnsVerified: false,
    pricesIncludeTaxVerified: false, heldProductsByReason: held, entries,
  };
}

function validBarcode(value) {
  if (typeof value !== "string" || !/^(?:\d{8}|\d{12,14})$/.test(value) || /^0+$/.test(value)) return false;
  return [...value].reverse().reduce((sum, n, i) => sum + Number(n) * (i % 2 ? 3 : 1), 0) % 10 === 0;
}

function escapeXml(value) {
  requireCheck(typeof value === "string" && value.isWellFormed() &&
    !/[\u0000-\u001F\uFFFE\uFFFF]/u.test(value), "Invalid XML content.");
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function build(snapshot, manifest, now = Date.now()) {
  const live = new Map(review(snapshot, now).entries.map(entry => [entry.offer.id, entry]));
  requireCheck(manifest.indiaShippingAndReturnsVerified === true &&
    manifest.pricesIncludeTaxVerified === true, "Verify Indian shipping, returns and tax-inclusive pricing.");
  const selected = new Set();
  const barcodes = new Set();
  const items = [];
  for (const row of manifest.entries) {
    if (row.approved !== true) continue;
    const current = live.get(row.offer.id);
    requireCheck(current && isDeepStrictEqual(row.offer, current.offer) &&
      isDeepStrictEqual(row.policy, current.policy), "Offer changed or unavailable. Review again.");
    requireCheck(!selected.has(row.offer.id), "Duplicate approval.");
    selected.add(row.offer.id);
    requireCheck(row.mediaRightsConfirmed === true && row.checkoutConfirmed === true,
      "Confirm media rights and checkout.");
    const { condition, family, gender, age_group, gtin, mpn } = row;
    requireCheck(["new", "used", "refurbished"].includes(condition), "Confirm actual condition.");
    requireCheck(["apparel", "equipment"].includes(family), "Confirm product family.");
    const fields = { ...current.offer, condition };
    if (family === "apparel") {
      requireCheck(fields.size && fields.color && ["male", "female", "unisex"].includes(gender) &&
        ["newborn", "infant", "toddler", "kids", "adult"].includes(age_group), "Confirm apparel attributes.");
      Object.assign(fields, { gender, age_group });
    }
    requireCheck(typeof gtin === "string" && typeof mpn === "string" && (gtin || mpn),
      "Add a verified manufacturer identifier.");
    if (gtin) {
      requireCheck(validBarcode(gtin) && !barcodes.has(gtin.padStart(14, "0")), "Invalid or duplicate GTIN.");
      barcodes.add(gtin.padStart(14, "0"));
      fields.gtin = gtin;
    }
    if (mpn) {
      requireCheck(mpn === text(mpn, 70), "Invalid manufacturer part number.");
      fields.mpn = mpn;
    }
    items.push("<item>" + Object.entries(fields)
      .map(([key, value]) => "<g:" + key + ">" + escapeXml(value) + "</g:" + key + ">")
      .join("") + AD_EXCLUSIONS + "</item>");
  }
  requireCheck(items.length, "No approved offers. No file created.");
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel>\n' +
    "<title>GymDrobe</title><link>" + SHOP + "/</link><description>GymDrobe India</description>\n" +
    items.join("\n") + "\n</channel></rss>\n";
}

if (require.main === module) {
  const read = file => JSON.parse(readFileSync(file, "utf8"));
  try {
    const [mode, input, output, approvals] = process.argv.slice(2);
    requireCheck((mode === "review" && !approvals) || (mode === "build" && approvals),
      "Use review SNAPSHOT OUTPUT or build SNAPSHOT OUTPUT APPROVALS.");
    const snapshot = read(input);
    const result = mode === "review" ? JSON.stringify(review(snapshot), null, 2) + "\n"
      : build(snapshot, read(approvals));
    writeFileSync(output, result, { flag: "wx", mode: 0o600 });
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Invalid JSON file." : error.message);
    process.exitCode = 1;
  }
}
module.exports = { review, build };
