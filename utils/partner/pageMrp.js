"use strict";
const { createHash } = require("node:crypto");
const { fetchPage } = require("./crawl");
const { amount, amounts, label, stats, exempt } = require("./mrp");
const { hundredths, restrictedPrice } = require("./pricing");
const day = 86400000;

// Bind evidence to the same public item, variant, SKU, option and selling
// price across syncs. A stock-only change does not require another download.
function fingerprint(row) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.id,
        row.url,
        row.currency,
        row.variants.map((v) => [
          v.id,
          v.sku,
          v.size,
          v.color,
          hundredths(v.sourcePrice, "source price", 1e10),
        ]),
      ]),
    )
    .digest("hex");
}
function usable(row, source) {
  if (
    source.platform !== "shopify" ||
    source.currency !== "INR" ||
    row.currency !== "INR" ||
    !Number.isSafeInteger(row.id) ||
    !row.variants?.length ||
    !/^\/products\/[a-z0-9_-]+\.json$/i.test(row.inventoryUrl) ||
    row.url !== source.origin + row.inventoryUrl.slice(0, -5)
  )
    return false;
  const skus = new Set(),
    ids = new Set();
  for (const v of row.variants) {
    if (
      typeof v.sku !== "string" ||
      !v.sku.trim() ||
      skus.has(v.sku) ||
      !Number.isSafeInteger(v.id) ||
      v.id <= 0 ||
      ids.has(String(v.id))
    )
      return false;
    skus.add(v.sku);
    ids.add(String(v.id));
  }
  return true;
}

function readCache(row, source, now = Date.now()) {
  const stamp = row.pageMrp;
  if (
    !stamp?.values?.length ||
    !Number.isFinite(stamp.checkedAt) ||
    !Number.isFinite(stamp.expires) ||
    stamp.checkedAt > now ||
    !(stamp.expires > now) ||
    stamp.expires - stamp.checkedAt > day ||
    !usable(row, source) ||
    stamp.key !== fingerprint(row)
  )
    return;
  return new Map(stamp.values);
}

function corroborated(row, source, now) {
  const stamp = row.pageMrp;
  if (!usable(row,source) || !Number.isFinite(stamp?.checkedAt) ||
      !Number.isFinite(stamp.expires) || stamp.checkedAt > now || stamp.expires <= now ||
      stamp.expires - stamp.checkedAt > day || stamp.key !== fingerprint(row) ||
      !Array.isArray(stamp.matches) || stamp.conflicts?.length) return false;
  const ids = new Set(stamp.matches);
  return row.variants.every(v=>ids.has(String(v.id)));
}

function extract(html, row, now = Date.now()) {
  const values = new Map(), matches = new Set(), conflicts = new Set();
  const variants = new Map(row.variants.map((v) => [v.sku, v]));
  let expires = now + day;
  function inspect(p) {
    if (p?.["@type"] !== "Product") return;
    const v = variants.get(p.sku);
    if (!v) return;
    const list = [p.offers].flat();
    if (list.length !== 1 || list[0]?.["@type"] !== "Offer") return;
    const offer = list[0];
    // Only recognize a product-scoped declaration by exact public variant
    // URL AND SKU. Ignore recommendations and the default product's price.
    const url = row.url + "?variant=" + v.id;
    if (
      (p.url || offer.url) !== url ||
      (offer.url && offer.url !== url) ||
      (offer.sku && offer.sku !== v.sku) ||
      (p.color && p.color !== v.color) ||
      (p.size && p.size !== v.size) ||
      offer.priceCurrency !== "INR" ||
      !offer.price || restrictedPrice(p, offer) || offer.eligibleCustomerType || offer.eligibleQuantity ||
      offer.membershipPointsEarned || offer.validForMemberTier || offer.priceSpecification?.validForMemberTier
    )
      return;
    const until = offer.priceValidUntil || offer.validThrough;
    const end = until ? Date.parse(until) : expires;
    if (
      !(end > now) ||
      (offer.validFrom && !(Date.parse(offer.validFrom) <= now))
    )
      return;
    const id = String(v.id);
    expires = Math.min(expires, end);
    if (hundredths(offer.price, "page price", 1e10) !==
        hundredths(v.sourcePrice, "source price", 1e10)) {
      conflicts.add(id);
      values.delete(id);
      matches.delete(id);
      return;
    }
    if (conflicts.has(id)) return;
    matches.add(id);
    const found = [...amounts(p), ...amounts(offer)];
    const explicit = label(p.description);
    if (explicit) found.push(explicit);
    for (const value of found) {
      const price = amount(value);
      if (values.has(id) && values.get(id) !== price)
        throw Error("Conflicting variant MRP declarations.");
      values.set(id, price);
      expires = Math.min(expires, end);
    }
  }
  // Parse HTML boundaries. Shopify scripts can contain a literal "<template"
  // inside JavaScript which must not swallow the next active product schema.
  const scripts = [];
  let depth = 0, content = null;
  const inactive = new Set(["template","noscript","textarea","title","iframe","xmp"]);
  const parser = new (require("htmlparser2").Parser)({
    onopentag(name, attrs) {
      if (inactive.has(name)) depth++;
      if (!depth && name === "script" &&
          attrs.type?.trim().toLowerCase() === "application/ld+json") content = "";
    },
    ontext(text) { if (content !== null) content += text; },
    onclosetag(name) {
      if (inactive.has(name)) depth--;
      if (name === "script" && content !== null) {
        scripts.push(content);
        content = null;
      }
    },
  });
  parser.end(html);
  for (const script of scripts) {
    let json;
    try {
      json = JSON.parse(script);
    } catch {
      continue;
    }
    for (const doc of [json].flat()) {
      for (const node of [doc?.["@graph"] || doc].flat()) {
        if (node?.["@type"] === "ProductGroup") {
          if (
            String(node.productGroupID) !== String(row.id) ||
            node.url !== row.url ||
            !Array.isArray(node.hasVariant)
          )
            continue;
          for (const p of node.hasVariant) inspect(p);
        } else if (node?.["@type"] === "Product" && node.url === row.url && Array.isArray(node.offers)) {
          // A parent SKU, description or MRP may belong to the default option only.
          // Bind each child offer to its own SKU and exact variant URL.
          if (restrictedPrice(node)) continue;
          for (const offer of node.offers)
            inspect({"@type":"Product",sku:offer?.sku,url:offer?.url,offers:offer});
        } else inspect(node);
      }
    }
  }
  return {
    version: 2,
    key: fingerprint(row),
    checkedAt: now,
    expires,
    values: [...values],
    matches: [...matches],
    conflicts: [...conflicts],
  };
}
async function check(row, source, reader) {
  const result = await fetchPage(
    source,
    row.url,
    ["text/html", "application/xhtml+xml"],
    reader,
  );
  if (result.url && result.url !== row.url)
    throw Error("The product page moved.");
  return extract(result.buffer.toString("utf8"), row);
}
// Re-read page-only MRP evidence before accepting an order. Missing or
// expired evidence fails the existing checkout rules.
async function verifyLive(row, source, listing, reader) {
  if (!listing.source?.pageMrp?.values?.length || !usable(row, source)) return;
  row.pageMrp = await check(row, source, reader);
  if (row.pageMrp.conflicts.length) throw Error("Official variant prices disagree.");
}
async function enrichPrices(source, rows, reader, cache) {
  if ((!source.mrpRequired && !source.syncPrice) || source.platform !== "shopify") return;
  const now = Date.now(),
    pending = [];
  for (const row of rows) {
    try {
      if (
        !usable(row, source) ||
        (!source.syncPrice && (exempt(source, row) || stats(row, source).verified))
      )
        continue;
      if (row.hydrogen) continue;
      if (row.offerPage && corroborated(row,source,now)) continue;
      const saved = cache.get(String(row.id))?.pageMrp;
      if (saved && saved.key === fingerprint(row)) {
        row.pageMrp = saved;
        if (saved.retryAfter > now) continue;
        const refreshAt = saved.conflicts?.length
          ? saved.checkedAt + 240000
          : saved.expires - ((saved.values?.length || saved.matches?.length) ? day / 4 : 0);
        if (saved.version === 2 && refreshAt > now) continue;
      }
      pending.push(row);
    } catch {
      /* Leave invalid rows to normal validation. */
    }
  }
  // Bound the extra crawl per catalogue page. Prefer expiring evidence,
  // then unvisited rows, then the oldest negative check. Rotate across
  // worker restarts even when the run interval exceeds the cache lifetime.
  const priority = (p) =>
    p.pageMrp?.values?.length ? -day : p.pageMrp?.checkedAt || 0;
  pending.sort((a, b) => priority(a) - priority(b));
  const budget = source.interval >= 60 ? 3 : source.syncPrice ? 5 : 1;
  for (const row of pending.slice(0, budget)) {
    if (Date.now() - now > 4500) break;
    try {
      row.pageMrp = await check(row, source, reader);
    } catch (error) {
      // Respect a whole-site throttle before making any further requests.
      if (error.retryAfterMs != null) throw error;
      row.pageMrp = {
        ...(row.pageMrp || {
          key: fingerprint(row),
          values: [],
          checkedAt: now,
        }),
        retryAfter: now + 3600000,
      };
      break;
    }
  }
}
module.exports = { fingerprint, usable, corroborated, extract, readCache, verifyLive, enrichPrices };
