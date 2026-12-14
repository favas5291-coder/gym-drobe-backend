"use strict";
const { fetchPage } = require("./crawl");
const { extract, corroborated } = require("./pageMrp");
const { applyAjaxComparison } = require("./mrp");
const { shopify } = require("./adapters");
const { secureUrl } = require("./access");

// When the catalogue's product JSON is missing, use the storefront's
// variant data only with a separate, current INR offer for every option.
async function readPage(source, url, reader) {
  const canonical = secureUrl(url, source.origin);
  if (
    !/^\/products\/[a-z0-9_-]+$/i.test(new URL(canonical).pathname) ||
    new URL(canonical).search
  )
    throw Error("Unmatched product");
  const html = await fetchPage(
    source,
    canonical,
    ["text/html", "application/xhtml+xml"],
    reader,
  );
  if (html.url && html.url !== canonical) throw Error("Moved product");
  const embedded = require("./hydrogen").parse(html.buffer.toString(), canonical, source);
  if (embedded) return embedded;
  const response = await fetchPage(
    source,
    canonical + ".js",
    ["application/json", "application/javascript", "text/javascript"],
    reader,
  );
  if (response.url && response.url !== canonical + ".js")
    throw Error("Moved product");
  const item = JSON.parse(response.buffer.toString());
  if (
    !item ||
    !item.variants?.length ||
    !Array.isArray(item.images) ||
    !Array.isArray(item.options) ||
    item.requires_selling_plan ||
    item.url !== new URL(canonical).pathname
  )
    throw Error("Cannot verify this product.");
  const variants = item.variants.map((v) => {
    if (
      !Number.isSafeInteger(v.price) ||
      v.price <= 0 ||
      v.price > 1e10 ||
      typeof v.available !== "boolean" ||
      v.requires_selling_plan ||
      v.quantity_rule?.min > 1 ||
      v.quantity_rule?.increment > 1 ||
      v.quantity_rule?.max === 0
    )
      throw Error("Cannot verify this offer.");
    return {
      ...v,
      price: (v.price / 100).toFixed(2),
      compare_at_price: undefined,
      regular_price: undefined,
      inventory_quantity: undefined,
    };
  });
  const row = shopify(
    {
      ...item,
      variants,
      body_html: item.description,
      product_type: item.type,
      images: item.images.map((src) => ({
        src: new URL(src, source.origin).href,
      })),
    },
    source,
  );
  if (row.url !== canonical) throw Error("Unmatched product");
  row.pageMrp = extract(html.buffer.toString(), row);
  if (!corroborated(row, source, Date.now()))
    throw Error("Cannot verify price match.");
  for (const [i, variant] of row.variants.entries())
    applyAjaxComparison(source, row, variant, item, item.variants[i]);
  require("./media").complete(row, item);
  row.sitemapProduct = true;
  row.offerPage = true;
  return row;
}
module.exports = { readPage };
