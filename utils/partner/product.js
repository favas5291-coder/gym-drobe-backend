"use strict";
const { offerQuote, restrictedPrice } = require("./pricing");
const { secureUrl } = require("./access");
const { listingCopy } = require("./listingCopy");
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
  if (require("./deferredStock").restriction(row) || row.availability === false || row.availability === "out_of_stock")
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
function normalized(raw, source, overrides = {}, { preview = false, isolateCeilings = false } = {}) {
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
  if (
    source.repairEnabled &&
    [name, brand, category, raw.subcategory].some(
      (value) =>
        value &&
        /https?:|www\.|[<>@]|\b(?:ignore (?:all|the|previous)|system prompt|api key|password|supplier cost|commission amount|click here|coupon code|buy now|shop now)\b/i.test(
          value,
        ),
    )
  )
    throw Error(
      "Check the source title, brand or category for non-product text.",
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
    ids = new Set(),
    allowances = [],
    pricingDetails = [],
    variantPrices = [],
    variantSkus = [],
    variants = Object.create(null);
  // Some suppliers omit counts for sold-out sizes. An explicit negative
  // observation is a safe zero alongside counted siblings, never permission
  // to infer the quantity of a positive status-only variant.
  const hasCounts = offers.some(v => v?.stock != null);
  // Conversely, some stores expose a numeric zero only for sold-out sizes
  // and hide positive counts. Keep the zero unavailable in the status ledger.
  // A single positive or malformed count still requires the counted ledger.
  const zero = v => v.stock === 0 || v.stock === "0";
  const statusWithZeros = hasCounts && offers.every(v => v.stock == null || zero(v)) &&
    offers.some(v => statusOnly(v, source) && v.availability === true);
  let total = 0, stockPending = false, withheld;
  const split = isolateCeilings && source.mrpRequired && overrides?.price == null &&
    require("./verifiedOptions").canSplit(source) && !require("./mrp").exempt(source, raw);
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
    if (raw.variants && v.id != null) {
      // Shopify numeric and Admin GID keys refer to the same option.
      // Never let both copies inherit a single supplier approval.
      const id = require("./mrp").shopifyId(String(v.id).trim(), "ProductVariant", source.platform);
      if ((!Number.isSafeInteger(v.id) && typeof v.id !== "string") ||
          !id || id.length > 512 || ids.has(id))
        throw Object.assign(Error("Ambiguous or invalid source variant ID."), { code: "VARIANT_IDENTITY" });
      ids.add(id);
    }
    const restriction = require("./deferredStock").restriction(v);
    const sold = v.availability === false || v.availability === "out_of_stock";
    const status = (statusOnly(v, source) && (!hasCounts || statusWithZeros || !sold)) ||
      (statusWithZeros && zero(v) && v.id != null);
    // Zero in the numeric ledger means no counted inventory. Permission to order
    // one is a separate, locally consumable allowance, never a supplier quantity.
    // Missing quantities can produce a display-only draft. Keep the source
    // unknown and allocate no sellable stock. Checkout never uses preview mode.
    const pending = preview && !restriction && !status && v.stock == null &&
      v.availability !== false && v.availability !== "out_of_stock";
    if (pending) stockPending = true;
    const deliverable = v?.deliveryAvailable !== false && raw.deliveryAvailable !== false &&
      !v?.discontinued && !v?.publicationRestricted && !raw.discontinued && !raw.publicationRestricted;
    const count = status || pending || !deliverable ? 0 : stock(v);
    if (status) {
      const available = deliverable && !restriction && !zero(v) && v.availability === true;
      allowances.push({
        size,
        color,
        available,
        remaining: available && source.statusSales === true ? 1 : 0,
      });
    }
    const { active, comparison } = require("./offers");
    if (!active(raw, v))
      throw Error(
        "Promotion outside its validity window. Refresh the selling price.",
      );
    let amount;
    try {
      amount = offerQuote(raw, v, source, overrides);
    } catch (error) {
      // Preserve the exact slot for inventory reconciliation but never give
      // it a price. Callers must prove a separately covered subset or abort.
      // A member-only price for one size cannot become a public quote,
      // even when the supplier has declared a valid MRP for that size.
      // A product-wide condition still blocks the whole product.
      const optionOnly = error.code === "CONDITIONAL_PRICE" && !restrictedPrice(raw);
      if (!split || !status || (!optionOnly && !/exceeds (?:the supplied )?MRP/i.test(error.message)))
        throw error;
      withheld = error;
    }
    pricingDetails.push(amount ? { size, color, ...amount } :
      { size, color, hold: withheld.code === "CONDITIONAL_PRICE"
        ? "Unconditional price needed" : "Selling price exceeds MRP" });
    const deal = amount && comparison(raw, v, source, amount.sellingPaise);
    variantPrices.push({
      ...(deal ? { comparison: deal } : {}),
      size,
      color,
      customerUnitAmount: amount?.sellingPaise ?? null,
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
  const list = (values) =>
    (Array.isArray(values) ? values : values ? [values] : []).map((s) =>
      plain(s, 500),
    );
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
    highlights: list(raw.features || raw.highlights),
    careInstructions: list(raw.careInstructions || raw.care_instructions),
    specifications: Object.fromEntries(
      Object.entries(
        raw.specifications &&
          typeof raw.specifications === "object" &&
          !Array.isArray(raw.specifications)
          ? raw.specifications
          : {},
      )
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
    price: withheld ? null : Math.min(...variantPrices.map((v) => v.customerUnitAmount)) / 100,
  };
  if (raw.sizeChart)
    fields.specifications["Size chart"] = plain(raw.sizeChart, 1500);
  if (source.repairEnabled) {
    Object.assign(fields, listingCopy(raw, fields));
    if (raw.labels && typeof raw.labels === "object") {
      const { size, color } = raw.labels;
      fields.optionLabels = {
        size: [
          "Size",
          "Option",
          "Pack size",
          "Capacity",
          "Weight",
          "Length",
        ].includes(size)
          ? size
          : "Size",
        color: ["Colour", "Flavour", "Option", "Style", "Material"].includes(
          color,
        )
          ? color
          : "Colour",
      };
    }
    // Use the source launch date, not first discovery, and roll off the New
    // flag after the initial window. The worker protects existing curation.
    if (
      typeof raw.launchedAt === "string" &&
      /^\d{4}-\d{2}-\d{2}T/.test(raw.launchedAt)
    ) {
      const age = Date.now() - Date.parse(raw.launchedAt);
      if (Number.isFinite(age))
        fields.isNewArrival = age >= 0 && age < 30 * 86400000;
    }
  }
  const groups = raw.colorImages ?? require("./media").galleries(offers);
  if (raw.colorImages || groups.length)
    fields.colorImages = require("../productImages").normalizeColorImages(
      groups.map((row) => ({
        color: plain(row.color, 80),
        images: row.images.map((url) => mediaUrl(url, source)),
      })),
      fields.colors,
    );
  return { canonical, fields, pricingDetails, ...(withheld ? {withheld} : {}), ...(stockPending ? {stockPending} : {}) };
}
module.exports = { normalized, stock, plain };
