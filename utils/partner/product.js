"use strict";
const { offerQuote } = require("./pricing");
const { secureUrl } = require("./access");
function plain(value, max = 200) {
  if (value == null) return "";
  if (!["string", "number"].includes(typeof value))
    throw Error("Unexpected text field.");
  return String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
function stock(row) {
  if (row.availability === false || row.availability === "out_of_stock")
    return 0;
  if (
    !["string", "number"].includes(typeof row.stock) ||
    !/^\d+$/.test(String(row.stock)) ||
    !Number.isSafeInteger(Number(row.stock)) ||
    Number(row.stock) > 1000000
  )
    throw Error(
      row.availability === true
        ? "In stock, quantity unknown. Supply a verified stock quantity."
        : "Availability and stock quantity unknown. Connect an inventory feed.",
    );
  return Number(row.stock);
}
function mediaUrl(value, source) {
  if (typeof value !== "string" || !value.trim())
    throw Error("Partner media URL is missing.");
  const url = new URL(secureUrl(new URL(value, source.origin)));
  const allowed = new Set([
    new URL(source.origin).hostname,
    ...(process.env.PARTNER_MEDIA_HOSTS || "")
      .split(",")
      .map((h) => h.trim().toLowerCase()),
  ]);
  if (["shopify", "shopify-admin"].includes(source.platform))
    allowed.add("cdn.shopify.com");
  if (!allowed.has(url.hostname))
    throw Error("Approve the partner media host: " + url.hostname);
  return url.href;
}
function normalized(raw, source, overrides = {}) {
  if (!raw || raw.unsupported)
    throw Error("A complete variant and current-price feed is required.");
  const { prepare, statusOnly } = require("./repair");
  raw = prepare(raw, source);
  const name = plain(raw.name),
    brand = plain(raw.brand || source.brand, 100),
    category = plain(
      source.categoryMap?.get?.(raw.category) ||
        source.categoryMap?.[raw.category] ||
        raw.category ||
        source.defaultCategory,
      100,
    );
  if (!name) throw Error("The source product name is missing.");
  if (!brand) throw Error("Set the brand name on this connection.");
  if (!category)
    throw Error(
      "The source category is missing. Set a default GymDrobe category or supply a category in the feed.",
    );
  if (!raw.url) throw Error("The canonical source product URL is missing.");
  const canonical = secureUrl(raw.url, source.origin),
    images = (raw.images || []).map((u) => mediaUrl(u, source));
  if (!images.length) throw Error("Product photographs are missing.");
  if (!Array.isArray(raw.variants) && raw.variants != null)
    throw Error("Invalid offer list.");
  const offers = raw.variants || [raw];
  if (!offers.length || offers.length > 2500)
    throw Error("Invalid number of variants.");
  const sizes = new Set(),
    colors = new Set(),
    keys = new Set(),
    allowances = [],
    pricingDetails = [],
    variantPrices = [],
    variantSkus = [],
    variants = Object.create(null);
  let total = 0;
  for (const v of offers) {
    const size = plain(v.size, 50),
      color = plain(v.color, 80);
    for (const label of [size, color])
      if (
        label &&
        (label.includes(".") ||
          label.startsWith("$") ||
          ["__proto__", "prototype", "constructor", "default"].includes(label))
      )
        throw Error("Invalid variant name.");
    const identity = JSON.stringify([size, color]);
    if (keys.has(identity))
      throw Error("Ambiguous size and colour. Supply distinct offers.");
    keys.add(identity);
    const status = statusOnly(v, source);
    // Zero in the numeric ledger means no counted inventory. Permission to order
    // one is a separate, locally consumable allowance, never a supplier quantity.
    const count = status ? 0 : stock(v);
    if (status)
      allowances.push({
        size,
        color,
        available: v.availability,
        remaining: v.availability && source.statusSales === true ? 1 : 0,
      });
    const { active, comparison } = require("./offers");
    if (!active(raw, v))
      throw Error(
        "Promotion outside its validity window. Refresh the selling price.",
      );
    const amount = offerQuote(raw, v, source, overrides);
    pricingDetails.push({ size, color, ...amount });
    const deal = comparison(raw, v, source, amount.sellingPaise);
    variantPrices.push({
      ...(deal ? { comparison: deal } : {}),
      size,
      color,
      customerUnitAmount: amount.sellingPaise,
      mrpUnitAmount:
        (v.mrp ?? raw.mrp) != null
          ? Math.round(Number(v.mrp ?? raw.mrp) * 100)
          : null,
      taxInclusive: true,
    });
    total += count;
    if (size) sizes.add(size);
    if (color) {
      colors.add(color);
      (variants[color] ??= Object.create(null))[size || "default"] = count;
    } else if (size) variants[size] = count;
    if (v.sku && (size || color))
      variantSkus.push({ size, color, sku: plain(v.sku, 100).toUpperCase() });
  }
  if (allowances.length && allowances.length !== offers.length)
    throw Error(
      "Mixed stock formats. Supply consistent variant quantities or availability.",
    );
  if (
    variantPrices.some(
      (v) =>
        sizes.size > 0 !== Boolean(v.size) ||
        colors.size > 0 !== Boolean(v.color),
    )
  )
    throw Error("Incomplete variant options.");
  const fields = {
    name,
    ...(source.repairEnabled
      ? { gender: plain(raw.gender, 50), availabilityOptions: allowances }
      : {}),
    brand,
    category,
    subcategory: plain(raw.subcategory, 100),
    description: plain(raw.description, 5000),
    material: plain(raw.material, 500),
    images,
    image: images[0],
    videoUrl: raw.videoUrl ? mediaUrl(raw.videoUrl, source) : "",
    highlights: (raw.features || []).map((s) => plain(s, 500)),
    careInstructions: (raw.careInstructions || []).map((s) => plain(s, 500)),
    specifications: Object.fromEntries(
      Object.entries(raw.specifications || {})
        .filter(
          ([k]) =>
            /^[\w -]{1,60}$/.test(k) &&
            !["constructor", "prototype", "__proto__"].includes(k),
        )
        .map(([k, v]) => [k, plain(v, 500)]),
    ),
    sizes: [...sizes],
    colors: [...colors],
    variants,
    variantPrices,
    variantSkus,
    stock: total,
    discount: 0,
    price: Math.min(...variantPrices.map((v) => v.customerUnitAmount)) / 100,
  };
  if (raw.sizeChart)
    fields.specifications["Size chart"] = plain(raw.sizeChart, 1500);
  const groups = raw.colorImages ?? require("./media").galleries(offers);
  if (raw.colorImages || groups.length)
    fields.colorImages = require("../productImages").normalizeColorImages(
      groups.map((row) => ({
        color: plain(row.color, 80),
        images: row.images.map((url) => mediaUrl(url, source)),
      })),
      fields.colors,
    );
  return { canonical, fields, pricingDetails };
}
module.exports = { normalized, stock, plain };
