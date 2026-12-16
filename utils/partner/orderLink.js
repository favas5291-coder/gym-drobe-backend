"use strict";

const { safeMeeshoLink } = require("../meeshoUrl");
const { canonicalUrl } = require("./identity");
const { shopifyId } = require("./mrp");

// Only public product and option identifiers may travel to the brand. Never
// forward arbitrary feed queries, including sign-in tokens or redirect targets.
function productUrl(input, origin) {
  if (!input || !origin) throw Error("Missing product URL");
  const link = safeMeeshoLink(canonicalUrl(input, origin));
  if (!link) throw Error("Invalid product URL");
  const url = new URL(link);
  const path = decodeURIComponent(url.pathname);
  if (/(?:^|\/)(?:account|login|cart|checkout|orders?|redirect|search|auth|share|collections?)\/?$/i.test(path) ||
      /(?:^|\/)(?:login|cart|checkout|orders?|redirect|search|auth|share|account)(?:\/|$)|[?#@\\\x00-\x1f]/i.test(path))
    throw Error("Expected a product page");
  const keys = new Set();
  for (const [key, value] of url.searchParams) {
    const name = key.toLowerCase();
    if (keys.has(name) ||
      !/^(?:variant|variant_id|variation_id|product_id|product|id|sku|size|colou?r|flavou?r|weight|pack|attribute_(?:pa_)?[\w-]+)$/.test(name) ||
      !/^[\p{L}\p{N} ._~-]{1,128}$/u.test(value))
      throw Error("Unverified product parameter");
    keys.add(name);
  }
  return url;
}
function selectionUrl(canonical, origin, platform, variant, variantId, selection) {
  const url = productUrl(selection || canonical, origin);
  const product = productUrl(canonical, origin);
  if (url.pathname !== product.pathname)
    throw Error("Unverified variant path");
  const shopify = ["shopify", "shopify-admin"].includes(platform);
  const normalized = shopifyId(variantId, "ProductVariant", platform);
  const numeric = /^[1-9]\d*$/.test(normalized) ? normalized : null;
  let confirmed = false;
  const slug = (s) => String(s || "").toLowerCase().replace(/[\s_-]+/g, "");
  for (const [name, value] of url.searchParams) {
    const key = name.toLowerCase();
    if (["variant", "variant_id", "variation_id"].includes(key)) {
      if (!variantId || value !== (shopify ? numeric : variantId))
        throw Error("Wrong variant");
      confirmed = true;
    } else if (key === "sku") {
      if (!variant.sku || value !== String(variant.sku)) throw Error("Wrong SKU");
    } else if (["product", "product_id", "id"].includes(key)) {
      if (value !== product.searchParams.get(name)) throw Error("Changed product");
    } else {
      const option = key.replace(/^attribute_(?:pa_)?/, "");
      const expected = /^(colour|color|flavour|flavor|style|material)$/.test(option)
        ? variant.color : /^(size|weight|pack|capacity|length)$/.test(option)
          ? variant.size : null;
      if (!expected || slug(value) !== slug(expected)) throw Error("Wrong option");
    }
  }
  for (const [key, value] of product.searchParams) {
    if (["product", "product_id", "id"].includes(key.toLowerCase()) &&
        url.searchParams.get(key) !== value) throw Error("Missing product");
  }
  if (shopify && numeric) {
    url.searchParams.set("variant", numeric);
    confirmed = true;
  }
  if (!safeMeeshoLink(url.href)) throw Error("Invalid selection URL");
  return { sourceUrl: url.href, selectedOptionConfirmed: confirmed };
}

// Never take a link from the checkout payload. The line itself already saves
// the immutable labels, quantity, selected options and storefront SKU.
function sourceSnapshot(listing, connection, variant, variantId) {
  const result = {
    sourceOrigin: connection.origin,
    sourceProductId: String(listing.externalId),
    sourceSku: String(variant.sku || ""),
  };
  try {
    if (!listing.canonical) return result;
    result.meeshoProductLink = productUrl(listing.canonical, connection.origin).href;
    result.optionUrl = selectionUrl(listing.canonical, connection.origin,
      connection.platform, variant, variantId, variant.variantUrl || variant.url).sourceUrl;
  } catch {
    // Preserve explicit blanks and flag invalid links for operator review.
    result.optionUrl = "";
  }
  return result;
}
function orderLink(source, listing, connection, variant, now) {
  const { origin, platform } = connection;
  if ((source.sourceOrigin && source.sourceOrigin !== origin) ||
      (listing.source?.id != null && listing.externalId &&
        String(listing.source.id) !== String(listing.externalId)) ||
      (source.sourceProductId && source.sourceProductId !== String(listing.externalId)) ||
      (source.sourceSku && source.sourceSku !== String(variant.sku || "")) ||
      source.meeshoProductLink === "" || source.optionUrl === "")
    throw Error("Missing or changed source identity");
  const current = productUrl(listing.canonical, origin).href;
  const original = source.meeshoProductLink && productUrl(source.meeshoProductLink, origin).href;
  const replacement = original && original !== current;
  if (replacement) {
    // A changed URL alone is never a match. Require a fresh, independent
    // observation of this same supplier product and the original option.
    if (!source.sourceProductId || !source.variantId || !listing.source?.url ||
        String(listing.source.id) !== source.sourceProductId ||
        productUrl(listing.source.url, origin).href !== current ||
        !(+listing.lastVerified > +source.sourceCheckedAt &&
          +listing.lastVerified <= now && now - listing.lastVerified <= 900000) ||
        listing.verificationError || listing.problem)
      throw Error("Unverified replacement");
  }
  const option = selectionUrl(current, origin, platform, variant, source.variantId,
    variant.variantUrl || variant.url || (!replacement && source.optionUrl));
  if (!replacement && source.optionUrl &&
      productUrl(source.optionUrl, origin).href !== productUrl(option.sourceUrl, origin).href)
    throw Error("Changed option URL");
  return {
    ...option,
    linkSource: replacement ? "verified-replacement" : original ? "snapshot" : "current-product",
    sourceDomain: new URL(origin).hostname,
  };
}
module.exports = { orderLink, sourceSnapshot, productUrl };
