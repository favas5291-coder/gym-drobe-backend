"use strict";
const { Parser } = require("htmlparser2");
const { hundredths, restrictedPrice } = require("./pricing");
const { usable, fingerprint, extract } = require("./pageMrp");
const { conflictingGtin } = require("./mrpIdentity");
function verify(condition, reason = "product") {
  if (!condition) throw Error("Cannot verify " + reason + ".");
}
// React Router's first loader frame is a table of JSON values and references.
// Never execute storefront JS or hydrate unrelated recommendations/promises.
function loader(table) {
  verify(Array.isArray(table) && table.length < 50000);
  let budget = 45000;
  function read(i, depth = 0) {
    verify(
      Number.isInteger(i) && i < table.length && depth < 24 && --budget > 0,
    );
    if (i < 0) return null;
    const value = table[i];
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((j) => read(j, depth + 1));
    const o = Object.create(null);
    for (const [key, n] of Object.entries(value)) {
      if (!/^_\d+$/.test(key)) continue;
      const label = table[Number(key.slice(1))];
      verify(
        typeof label === "string" &&
          label.length < 500 &&
          !Object.hasOwn(o, label),
      );
      if (
        (depth === 0 && label !== "loaderData") ||
        (depth === 1 && !/products\.\$handle$/.test(label)) ||
        (depth === 2 && label !== "product") ||
        (depth === 3 &&
          !/^(id|vendor|title|handle|description|productType|options|images|colorName|selectedOrFirstAvailableVariant|availableForSale|isGiftCard|requiresSellingPlan|collections|materialName|sizeChart|tags|mrp|maximumRetailPrice|maximum_retail_price|manufacturer_mrp|metafields|mrpField|maxRetailField|manufacturerField)$/.test(
            label,
          ))
      )
        continue;
      o[label] = read(n, depth + 1);
    }
    return o;
  }
  return Object.values(read(0).loaderData || {}).find((v) => v?.product)
    ?.product;
}
function frames(html) {
  let type, body, table, canonical;
  const products = [];
  const parser = new Parser({
    onopentag(tag, a) {
      if (tag === "link" && a.rel === "canonical") canonical = a.href;
      if (tag === "script") {
        type = a.type;
        body = "";
      }
    },
    ontext(text) {
      if (body !== undefined) body += text;
    },
    onclosetag(tag) {
      if (tag !== "script" || !body) return;
      const script = body.trim();
      body = undefined;
      if (type === "application/ld+json") {
        try {
          const doc = JSON.parse(script);
          for (const p of [doc["@graph"] || doc].flat())
            if (p?.["@type"] === "Product") products.push(p);
        } catch {}
      }
      const start = "window.__reactRouterContext.streamController.enqueue(";
      if (!table && script.startsWith(start)) {
        const frame = JSON.parse(
          script.slice(start.length, script.lastIndexOf(")")),
        );
        if (typeof frame === "string" && frame.startsWith("["))
          table = JSON.parse(frame);
      }
    },
  });
  parser.end(html);
  return { canonical, table, products };
}
function gid(value, kind) {
  const prefix = "gid://shopify/" + kind + "/";
  verify(typeof value === "string" && value.startsWith(prefix));
  const digits = value.slice(prefix.length);
  verify(/^[1-9]\d*$/.test(digits) && Number.isSafeInteger(+digits));
  return +digits;
}
function money(v) {
  verify(v?.currencyCode === "INR", "currency");
  let n;
  try {
    n = hundredths(v.amount, "source price", 1e10);
  } catch {}
  verify(n > 0, "price match");
  return n;
}
function parse(html, url, source) {
  try {
    return decode(html, url, source);
  } catch (e) {
    if (e.message?.startsWith("Cannot verify ")) throw e;
    throw Error("Cannot verify product payload.");
  }
}
function decode(html, url, source) {
  if (!html.includes("__reactRouterContext.streamController.enqueue(")) return;
  const { canonical, table, products } = frames(html);
  if (!table) return;
  const p = loader(table);
  if (!p) return;
  verify(
    canonical === url &&
      source.origin + "/products/" + p.handle === url &&
      source.currency === "INR" &&
      typeof p.title === "string" &&
      p.title.trim() &&
      !p.isGiftCard &&
      !p.requiresSellingPlan &&
      !restrictedPrice(p),
    "identity or product type",
  );
  const docs = products.filter((d) => d.url === url);
  const doc = docs[0],
    offer = doc?.offers;
  verify(
    docs.length === 1 &&
      doc.name === p.title &&
      doc.brand?.name === p.vendor &&
      offer?.["@type"] === "Offer" &&
      offer.url === url &&
      !restrictedPrice(doc, offer) &&
      !offer.priceSpecification &&
      !offer.eligibleCustomerType &&
      !offer.eligibleQuantity &&
      (!offer.validFrom || Date.parse(offer.validFrom) <= Date.now()) &&
      (!offer.priceValidUntil ||
        Date.parse(offer.priceValidUntil) > Date.now()) &&
      (!offer.validThrough || Date.parse(offer.validThrough) > Date.now()),
    "price match",
  );
  const selected = p.selectedOrFirstAvailableVariant;
  const publicAmount = money({
    currencyCode: offer.priceCurrency,
    amount: offer.price,
  });
  verify(
    selected?.sku &&
      doc.sku === selected.sku &&
      (!offer.sku || offer.sku === selected.sku),
    "variant identity",
  );
  verify(
    money(selected.price) === publicAmount &&
      offer.availability ===
        "https://schema.org/" +
          (selected.availableForSale ? "InStock" : "OutOfStock"),
    "price match",
  );
  // A fixed pack/style is safe only when every selected combination
  // explicitly carries it. Adjacent options cannot prove a size × colour grid.
  const axis = p.options?.[0],
    options = axis?.optionValues;
  verify(
    (p.options?.length === 1 || p.options?.length === 2) &&
      (/^(size|colou?r|title|capacity|volume|pack size|net weight|weight|length)$/i.test(
        axis.name,
      ) ||
        // Only the option-aware adapter retains a named size.
        // Keep the full supplier label for every variant identity check.
        (source.repairEnabled && /^(?:accessory|bottom) size$/i.test(axis.name))) &&
      Array.isArray(options) &&
      options.length &&
      options.length <= 250,
    "variant axis",
  );
  const second = p.options[1];
  const fixed = second?.optionValues?.[0];
  if (p.options.length === 2) {
    verify(
      /^size$/i.test(axis.name) &&
        /^(style|colou?r)$/i.test(second?.name) &&
        Array.isArray(second.optionValues) &&
        second.optionValues.length === 1 &&
        typeof fixed?.name === "string" &&
        fixed.name.trim() &&
        options.some(
          (o) =>
            o?.firstSelectableVariant?.id === fixed.firstSelectableVariant?.id,
        ),
      "variant axis",
    );
  }
  const color = second
    ? /^colou?r$/i.test(second.name)
      ? fixed.name
      : ""
    : /^colou?r$/i.test(axis.name)
      ? ""
      : p.colorName?.value?.trim();
  const extraName = second?.name || (color ? "Color" : "");
  const images = p.images?.nodes;
  verify(
    Array.isArray(images) &&
      images.length > 0 &&
      images.length <= 100 &&
      images.every((i) => typeof i?.url === "string"),
    "photographs",
  );
  const variants = options.map((opt) => {
    const v = opt?.firstSelectableVariant;
    verify(
      v?.product?.handle === p.handle &&
        typeof opt.name === "string" &&
        opt.name.trim() &&
        v.selectedOptions?.length === p.options.length &&
        (!second ||
          (v.selectedOptions[1]?.name === second.name &&
            v.selectedOptions[1]?.value === fixed.name)) &&
        v.selectedOptions[0]?.name === axis.name &&
        v.selectedOptions[0]?.value === opt.name &&
        typeof v.availableForSale === "boolean" &&
        !v.requiresSellingPlan &&
        !restrictedPrice(p, v) &&
        (!v.quantityRule ||
          (v.quantityRule.minimum === 1 && v.quantityRule.increment === 1)) &&
        !v.currentlyNotInStock,
      "variant",
    );
    money(v.price);
    if (v.id === selected.id)
      verify(
        v.sku === selected.sku &&
          !conflictingGtin(v, selected, doc, offer) &&
          v.availableForSale === selected.availableForSale &&
          money(v.price) === publicAmount,
        "price match",
      );
    return {
      id: gid(v.id, "ProductVariant"),
      sku: v.sku,
      ...require("./productFacts").facts(v),
      barcode: v.barcode,
      price: v.price.amount,
      available: v.availableForSale,
      option1: opt.name,
      option2: fixed?.name || color,
      featured_image: v.image?.url ? { src: v.image.url } : undefined,
      compare_at_price:
        v.compareAtPrice?.currencyCode === "INR"
          ? v.compareAtPrice.amount
          : undefined,
    };
  });
  verify(
    variants.some((v) => v.id === gid(selected.id, "ProductVariant")) &&
      variants.some((v) => v.available) === p.availableForSale &&
      new Set(options.map((o) => o.name)).size === variants.length,
    "variant identity",
  );
  const row = require("./adapters").shopify(
    {
      id: gid(p.id, "Product"),
      title: p.title,
      handle: p.handle,
      vendor: p.vendor,
      body_html: p.description,
      product_type: p.productType,
      options: [
        { name: axis.name },
        ...(extraName ? [{ name: extraName }] : []),
      ],
      variants,
      images: images.map((i) => ({ src: i.url, alt: i.altText })),
      collections: p.collections?.nodes,
      tags: p.tags,
    },
    source,
  );
  verify(usable(row, source), "variant identity");
  // Keep manufacturer evidence scoped to the commercial object it came
  // from. The default schema.org Offer describes one selected SKU only.
  const { amounts, amount } = require("./mrp");
  const evidence = (...records) => [
    ...new Set(records.flatMap(amounts).map((value) => amount(value))),
  ];
  const declared = evidence(p);
  if (declared.length) row.mrpEvidence = declared;
  for (const [i, opt] of options.entries()) {
    const v = opt.firstSelectableVariant;
    const values =
      v.id === selected.id ? evidence(v, selected, doc, offer) : evidence(v);
    if (values.length) row.variants[i].mrpEvidence = values;
  }
  Object.assign(row, require("./productFacts").facts(p, [
    {name:"material",value:p.materialName?.value},
    ...[].concat(doc.additionalProperty || []).slice(0,50),
  ]));
  const chart = p.sizeChart?.reference?.fields?.find(
    (f) => f.key === "image_cms",
  )?.reference?.image?.url;
  if (typeof chart === "string" && chart.startsWith("https://cdn.shopify.com/"))
    row.sizeChart = chart;
  if (color) row.colorImages = [{ color, images: row.images }];
  row.sitemapProduct = true;
  row.offerPage = true;
  row.hydrogen = true;
  // Hydrogen bypasses the generic price crawler. If the same response
  // includes a ProductGroup, check the complete group against these exact
  // IDs, option labels, SKUs and INR offers. Re-run at payment as well.
  // The default offer on its own remains scoped to the selected variant.
  const checkedAt = Date.now();
  row.pageMrp = html.includes("ProductGroup")
    ? extract(html, row, checkedAt, true)
    : { attemptedAt: checkedAt, checkedAt, outcome: "missing" };
  if (row.pageMrp.outcome === "missing" &&
      (declared.length || row.variants.some(v => v.mrpEvidence?.length) ||
       require("./mrp").sharedProductPrice(row, row.description)))
    row.pageMrp.outcome = "evidence";
  // Only corroborate a common price when ALL variants actually carry it.
  // Neither this nor compare-at is evidence of MRP or permission to buy.
  if (
    variants.every(
      (v) => hundredths(v.price, "source price", 1e10) === publicAmount,
    )
  )
    row.offerProof = { key: fingerprint(row), checkedAt: Date.now() };
  require("./media").complete(row, {
    id: row.id,
    media: images.map((i) => ({
      media_type: "image",
      src: i.url,
      alt: i.altText,
    })),
  });
  return row;
}
module.exports = { parse };
