"use strict";

// Some storefronts reuse a full size run of SKUs on a second product.
// Only separate explicit sibling pages with independent Shopify identities.
// The original listing retains its SKU keys and all its commercial state.
const prefix = "shopify-variant:";
const numeric = value => Number.isSafeInteger(value) && value > 0;
const sameOption = (a, b) => a && b && a.size && a.size === b.size &&
  a.color && a.color === b.color && sku(a) === sku(b);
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

// Separate two real colour/size runs on the same official Shopify store.
// A shared SKU alone never identifies a variant. Require product, URL,
// independent variant IDs and complete consistent option sets. The caller
// also checks for conflicting product IDs, cross-page barcodes and variant IDs.
function relatedRuns(a, b, source) {
  if (source.feed || source.currency !== "INR" || a.currency !== "INR" || b.currency !== "INR") return false;
  const family = row => {
    const handle = new URL(row.url).pathname.slice("/products/".length);
    const suffix = /-womens?$/;
    return { key: handle.replace(suffix, "").replaceAll("-", ""), women: suffix.test(handle) };
  };
  const x = family(a), y = family(b);
  if (!x.key || x.key !== y.key || x.women === y.women) return false;
  for (const item of [a,b]) {
    if (!Array.isArray(item.optionNames) || item.optionNames.length !== 2 ||
        !item.optionNames.includes("color") || !item.optionNames.includes("size")) return false;
    const options = new Set();
    for (const v of item.variants) {
      if (![v.size,v.color].every(s => typeof s === "string" && s.trim())) return false;
      const label = JSON.stringify([v.color.trim().toLowerCase(),v.size.trim().toLowerCase()]);
      if (options.has(label)) return false;
      options.add(label);
    }
  }
  const options = new Map(a.variants.map(v => [sku(v),v]));
  const shared = b.variants.filter(v => options.has(sku(v)));
  return shared.length >= 3 && shared.every(v => sameOption(options.get(sku(v)),v));
}

// A supplier may replace copied SKUs with distinct ones on a sibling page.
// Reconcile only never-sold blocked imports with a complete, unchanged ID
// and option history. Never transfer evidence or reservations between SKUs.
function correctedCopies(raw, entry, row, others, source, pinned) {
  const old = row.source, sibling = others[0]?.source;
  if (!source.repairEnabled || source.feed || source.mrpPolicy?.mode && source.mrpPolicy.mode !== "auto" ||
      source.verifiedMrps?.size || row.publicationState !== "blocked" || row.publicationHold ||
      row.applied?.everPublished !== false || !row.mrpMissing || row.overrides?.price != null ||
      row.overrides?.unpublish || row.discontinued || others.length !== 1 ||
      !proof(old, source) || !proof(sibling, source) || old.id !== raw.id ||
      old.url !== raw.url || raw.url !== sibling.url + "-women" ||
      old.brand !== raw.brand || old.variants.length !== pinned.size ||
      old.mrp != null || old.variants.some(v => v.mrp != null)) return false;
  const replacements = new Map();
  const used = new Set([...old.variants, ...sibling.variants].map(sku));
  for (const o of old.variants) {
    const v = raw.variants.find(x => x.id === o.id);
    if (!v || !pinned.has(prefix + o.id) || !v.size || !v.color ||
        v.size !== o.size || v.color !== o.color ||
        ["barcode","gtin","ean"].some(k => (v[k] || "") !== (o[k] || ""))) return false;
    if (sku(v) === sku(o)) continue;
    if (used.has(sku(v)) || !sibling.variants.some(x => sameOption(x,o))) return false;
    replacements.set("id:" + v.id, { from:sku(o), to:sku(v) });
  }
  if (!replacements.size) return false;
  entry.correctedCopies = replacements;
  return true;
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
    const prior = exact?.source || exact?.prepared?.raw;
    const pinned = new Set(exact?.identityKeys?.filter(k => k.startsWith(prefix)));
    if (scoped && (!incoming || !prior || ![...pinned].every(k => incoming.ids.has(k)) ||
        !prior.variants.every(o => raw.variants.some(v => v.id === o.id && sku(v) === sku(o))) &&
        !correctedCopies(raw, entry, exact, others, source, pinned)))
      throw Error("Review changed Shopify sibling identity.");
    if (!scoped && (!source.repairEnabled ||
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
      // A second case is a new size run on an already linked product.
      // Keep every prior option on its original ID and local SKU. The only
      // additions allowed here are exact labels on distinct variant IDs.
      const previous = proof(prior, source);
      const fresh = raw.variants.filter(v => !previous?.ids.has(prefix + v.id));
      const extension = exact && previous && prior.id === raw.id && prior.url === raw.url &&
        prior.brand === raw.brand && prior.variants.every(o =>
          raw.variants.some(v => o.id === v.id && sameOption(v, o))) &&
        fresh.length && fresh.every(v =>
          !prior.variants.some(o => o.color === v.color && o.size === v.size) &&
          saved?.variants?.some(o => sameOption(v, o)));
      const twin = ref && (incoming.path === ref.path + "-women" || ref.path === incoming.path + "-women") &&
        ref.skus.size === incoming.skus.size && [...ref.skus].every(k => incoming.skus.has(k));
      if (!ref || sibling.externalId !== String(saved.id) || sibling.canonical !== saved.url ||
          raw.id === saved.id || raw.brand !== saved.brand ||
          !(exact ? extension || scoped : twin || relatedRuns(raw, saved, source)) ||
          raw.variants.some(v => ref.skus.has("sku:" + sku(v)) && exact &&
            !pinned.has(prefix + v.id) && !fresh.includes(v)) ||
          [...ref.ids].some(k => incoming.ids.has(k)) ||
          raw.variants.some(v => codes(v).some(c => shared.has(c)))) {
        throw Error("Review conflicting Shopify product identifiers.");
      }
      for (const v of fresh) pinned.add(prefix + v.id);
      retained.delete(sibling);
    }
    entry.identityKeys = raw.variants.map(v =>
      pinned.has(prefix + v.id) ? prefix + v.id : "sku:" + sku(v));
    entry.separateSkus = pinned;
  }
  return [...retained];
}

function localSkus(raw, fields, pinned) {
  const bySku = new Map(raw.variants.map(v => [sku(v), v.id]));
  return fields.variantSkus.map(v => {
    const id = bySku.get(v.sku);
    if (!numeric(id)) throw Error("Check Shopify option identity.");
    if (!pinned.has(prefix + id)) return v;
    return { ...v, sku: "GD-SH-" + raw.id + "-" + id };
  });
}
module.exports = { separate, localSkus };
