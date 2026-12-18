"use strict";

// Some storefronts reuse a full size run of SKUs on a second product.
// Only separate explicit sibling pages with independent Shopify identities.
// The original listing retains its SKU keys and all its commercial state.
const prefix = "shopify-variant:";
const numeric = value => Number.isSafeInteger(value) && value > 0;
const sku = v => String(v.sku || "").trim().toUpperCase();

function proof(raw, source) {
  if (!raw || !numeric(raw.id) || !raw.name || !raw.brand ||
      !Array.isArray(raw.variants) || raw.variants.length < 2 ||
      !raw.variants.every(v => v && numeric(v.id) && /^[A-Z0-9_-]{1,80}$/.test(sku(v)))) return;
  const path = new URL(raw.url, source.origin).pathname;
  if (!/^\/products\/[a-z0-9_-]+$/.test(path) || raw.url !== source.origin + path ||
      raw.inventoryUrl !== path + ".json") return;
  const ids = new Set(raw.variants.map(v => prefix + v.id));
  const skus = new Set(raw.variants.map(v => "sku:" + sku(v)));
  if (ids.size !== raw.variants.length || skus.size !== ids.size) return;
  return { ids, skus, path };
}

function separate(rows, entries, source, listings) {
  if (source.platform !== "shopify") return listings;
  // Matching display names are common across gender-specific URLs. Never
  // use a title, price or option label to establish the product identity.
  const retained = new Set(listings);
  for (const listing of listings) {
    if (!listing.identityKeys?.some(k => k.startsWith(prefix))) continue;
    const at = entries.findIndex(e => e.id === listing.externalId && e.canonical === listing.canonical);
    if (at < 0 || rows.some((r, j) => j !== at &&
        r.variants?.some(v => listing.identityKeys.includes(prefix + v.id))))
      throw Error("Review conflicting Shopify sibling identity.");
  }
  for (const [i, entry] of entries.entries()) {
    const raw = rows[i];
    const exact = listings.find(r => r.externalId === entry.id && r.canonical === entry.canonical);
    const scoped = exact?.identityKeys?.some(k => k.startsWith(prefix));
    const others = listings.filter(r => r !== exact &&
      r.identityKeys?.some(k => entry.identityKeys.includes(k)));
    if (!scoped && !others.length) continue;
    const incoming = proof(raw, source);
    if (scoped && (!incoming || exact.identityKeys.length !== incoming.ids.size ||
        !exact.identityKeys.every(k => incoming.ids.has(k))))
      throw Error("Review changed Shopify sibling identity.");
    if (!scoped && (exact || !source.repairEnabled ||
        (source.mrpPolicy?.mode && source.mrpPolicy.mode !== "auto"))) continue;

    if (!incoming) throw Error("Review conflicting Shopify product identifiers.");
    if (others.length) {
      // Retry in isolation. Never suppress a listing needed by another row.
      if (rows.length !== 1 || others.length !== 1)
        throw Error("Process overlapping identities in order.");
      const sibling = others[0];
      const saved = sibling.source || sibling.prepared?.raw;
      const ref = proof(saved, source);
      const codes = v => [v.barcode, v.gtin, v.ean].filter(Boolean).map(x => String(x).trim());
      const shared = new Set(ref ? saved.variants.flatMap(codes) : []);
      if (!ref || sibling.externalId !== String(saved.id) || sibling.canonical !== saved.url ||
          raw.id === saved.id || raw.brand !== saved.brand ||
          !(incoming.path === ref.path + "-women" || ref.path === incoming.path + "-women") ||
          ref.skus.size !== incoming.skus.size || [...ref.skus].some(k => !incoming.skus.has(k)) ||
          [...ref.ids].some(k => incoming.ids.has(k)) ||
          raw.variants.some(v => codes(v).some(c => shared.has(c)))) {
        throw Error("Review conflicting Shopify product identifiers.");
      }
      retained.delete(sibling);
    }
    entry.identityKeys = [...incoming.ids];
    entry.separateSkus = true;
  }
  return [...retained];
}

function localSkus(raw, fields) {
  const bySku = new Map(raw.variants.map(v => [sku(v), v.id]));
  return fields.variantSkus.map(v => {
    const id = bySku.get(v.sku);
    if (!numeric(id)) throw Error("Check Shopify option identity.");
    return { ...v, sku: "GD-SH-" + raw.id + "-" + id };
  });
}
module.exports = { separate, localSkus };
