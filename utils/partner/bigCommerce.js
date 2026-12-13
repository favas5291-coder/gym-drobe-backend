"use strict";
const { secureUrl } = require("./access");
const { metadata } = require("./mrp");
const { galleries } = require("./media");

const catalogue = /\/v3\/catalog\/products\/?$/i;
function supports(body, address) {
  return (
    Array.isArray(body?.data) &&
    (body.platform === "bigcommerce" ||
      catalogue.test(new URL(address).pathname) ||
      (body.meta?.pagination &&
        body.data.some((p) => p?.custom_url?.url && p.inventory_tracking)))
  );
}

function detailUrl(p, source) {
  if (p.inventoryUrl) return secureUrl(p.inventoryUrl, source.origin);
  // Only derive a checkout endpoint for a supplier's actual V3 proxy.
  if (!source.feed || !Number.isSafeInteger(p.id) || p.id <= 0) return;
  const url = new URL(secureUrl(source.feed, source.origin));
  if (!catalogue.test(url.pathname)) return;
  url.pathname = url.pathname.replace(/\/$/, "") + "/" + p.id;
  url.search = "?include=variants,images,custom_fields,modifiers";
  return url.href;
}

function amounts(p, v, currency) {
  const base = v.price ?? p.price;
  // BigCommerce's zero sale_price means there's no active sale.
  const sale = v.sale_price ?? p.sale_price;
  const price =
    v.calculated_price ??
    (v.price == null && v.sale_price == null ? p.calculated_price : null) ??
    (sale == null || /^0(?:\.0+)?$/.test(String(sale)) ? base : sale);
  const currencies = [
    p.currency_code,
    p.currency,
    v.currency_code,
    v.currency,
    currency,
  ].filter(Boolean);
  return {
    currency: currencies.find((c) => c !== "INR") || currencies[0],
    sourcePrice: price,
    regularPrice: base,
    ...metadata({
      ...v,
      additionalProperty: [].concat(
        v.custom_fields || [],
        v.additionalProperty || [],
      ),
    }),
  };
}

function availability(p, v) {
  if (
    p.availability === "disabled" ||
    p.is_visible === false ||
    v?.purchasing_disabled === true
  )
    return false;
  if (
    p.availability === "available" &&
    p.is_visible === true &&
    ["variant", "product"].includes(p.inventory_tracking)
  ) {
    const stock =
      p.inventory_tracking === "variant"
        ? v?.inventory_level
        : p.inventory_level;
    if (Number.isSafeInteger(stock) && stock >= 0) return stock > 0;
  }
}

function variant(p, v, currency) {
  if (
    !Number.isSafeInteger(v.id) ||
    v.id <= 0 ||
    (v.product_id != null && v.product_id !== p.id)
  )
    throw Error("Invalid variant identity.");
  const other = [];
  let color;
  for (const option of v.option_values || []) {
    const name = option.option_display_name || option.display_name;
    if (!name || typeof option.label !== "string" || !option.label.trim())
      throw Error("Invalid variant label.");
    if (/^colou?r$/i.test(name.trim())) {
      if (color) throw Error("Multiple colour fields.");
      color = option.label.trim();
    } else other.push(option.label.trim());
  }
  return {
    id: v.id,
    sku: v.sku,
    barcode: v.gtin || v.upc,
    color,
    size: other.join(" / "),
    ...amounts(p, v, currency),
    stock:
      p.inventory_tracking === "variant"
        ? v.inventory_level
        : p.inventory_tracking === "product"
          ? p.inventory_level
          : undefined,
    availability: availability(p, v),
  };
}

function convert(p, source, currency) {
  if (!Number.isSafeInteger(p?.id) || p.id <= 0 || !Array.isArray(p.variants))
    throw Error("Include complete V3 variants.");
  if (p.variants.length > 2500) throw Error("Too many variants.");
  const variants = p.variants.map((v) => variant(p, v, currency));
  const images = (p.images || [])
    .filter((i) => i && (i.product_id == null || i.product_id === p.id))
    .sort(
      (a, b) =>
        Number(!!b.is_thumbnail) - Number(!!a.is_thumbnail) ||
        a.sort_order - b.sort_order,
    )
    .map((i) => i.url_standard || i.url_zoom || i.url_thumbnail);
  const media = variants.map((v, i) => ({
    ...v,
    image: p.variants[i].image_url,
  }));
  const unsupported =
    p.type !== "physical" ||
    (p.is_visible !== true && p.is_visible !== false) ||
    !["available", "disabled"].includes(p.availability) ||
    (p.modifiers || []).some((m) => m.is_required || m.required) ||
    (p.inventory_tracking === "variant" && !variants.length) ||
    (p.inventory_tracking !== "variant" && variants.length > 1) ||
    new Set(variants.map((v) => v.id)).size !== variants.length ||
    (variants.length > 1 && variants.some((v) => !v.size && !v.color)) ||
    p.order_quantity_minimum > 1 ||
    p.order_quantity_maximum > 0;
  return {
    bigCommerce: true,
    unsupported,
    id: p.id,
    name: p.name,
    sku: p.sku,
    barcode: p.gtin || p.upc,
    url: p.custom_url?.url
      ? secureUrl(p.custom_url.url, source.origin)
      : undefined,
    inventoryUrl: detailUrl(p, source),
    brand:
      p.brand_name ||
      p.brand?.name ||
      (typeof p.brand === "string" ? p.brand : undefined),
    category: p.category_name || p.categories?.find((c) => c?.name)?.name,
    description: p.description,
    images: [
      ...new Set([...images, ...media.map((v) => v.image)].filter(Boolean)),
    ],
    colorImages: galleries(media, [], p.id),
    ...amounts(p, p, currency),
    stock: p.inventory_tracking === "product" ? p.inventory_level : undefined,
    availability: availability(p),
    fulfillmentReady:
      p.is_visible === true &&
      p.availability === "available" &&
      (p.fulfillmentReady ?? source.dispatchConfirmed) === true,
    ...(variants.length ? { variants } : {}),
  };
}

function decode(body, source, address) {
  if (body.data.length > 2000)
    throw Error("Split the BigCommerce feed into smaller pages.");
  const pagination = body.meta?.pagination;
  const total = pagination?.total;
  const current = pagination?.current_page;
  const pages = pagination?.total_pages;
  const href = pagination?.links?.next || body.next;
  let next;
  if (href) {
    const url = new URL(href, address);
    if (typeof href === "string" && href.startsWith("?")) {
      // V3 frequently returns just a page and limit. Preserve the supplier’s scope and requested fields.
      for (const [key, value] of new URL(address).searchParams) {
        if (
          !["page", "limit", "cursor", "after", "before"].includes(key) &&
          !url.searchParams.has(key)
        )
          url.searchParams.set(key, value);
      }
    }
    next = secureUrl(url, source.origin);
    if (next === address) throw Error("Repeated BigCommerce feed page.");
  } else if (Number.isSafeInteger(current) && current > 0 && pages > current) {
    const url = new URL(address);
    url.searchParams.set("page", String(current + 1));
    next = secureUrl(url, source.origin);
  }
  const rows = body.data.map((p) => {
    try {
      return convert(p, source, body.currency_code || body.currency);
    } catch {
      return { id: p?.id, name: p?.name, bigCommerce: true, unsupported: true };
    }
  });
  return {
    rows,
    next,
    total: Number.isSafeInteger(total) && total >= 0 ? total : undefined,
  };
}

function live(body, listing, source) {
  const item = convert(body.data, source, body.currency_code || body.currency);
  if (String(item.id) !== listing.externalId || item.unsupported)
    throw Error("Cannot verify BigCommerce product.");
  if (
    item.sku !== listing.source.sku ||
    (item.variants?.length || 0) !== (listing.source.variants?.length || 0)
  )
    throw Error("BigCommerce options changed. Refresh this product.");
  const options = new Map((item.variants || []).map((v) => [v.id, v]));
  for (const previous of listing.source.variants || []) {
    const next = options.get(previous.id);
    if (
      !next ||
      next.size !== previous.size ||
      next.color !== previous.color ||
      next.sku !== previous.sku
    )
      throw Error("BigCommerce options changed. Refresh this product.");
  }
  return item;
}
module.exports = { supports, decode, live };
