"use strict";
const { createHash } = require("node:crypto");
const { fetchPage } = require("./crawl");
const { amount, amounts, label, sharedProductPrice, stats, exempt, shopifyId, shopifyVariantLink } = require("./mrp");
const { hundredths, restrictedPrice } = require("./pricing");
const { gtins, conflictingGtin } = require("./mrpIdentity");
const day = 86400000;
// Revisit negative observations once for explicit all-variant declarations
// and T4S details. Existing check budgets and retry windows still apply.
const manufacturerRevision = 2;

// Bind evidence to the same public item, variant, SKU, option and selling
// price across syncs. Supplier stock changes and reordering the same options
// cannot invalidate exact, unexpired MRP evidence keyed by variant ID.
function fingerprint(row, inputOrder = false) {
  const variants = row.variants.map(v => [
    v.id, v.sku, v.size, v.color, hundredths(v.sourcePrice, "source price", 1e10), ...gtins(v),
  ]);
  if (!inputOrder) variants.sort((a, b) => a[0] - b[0]);
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.id,
        row.url,
        row.currency,
        variants,
      ]),
    )
    .digest("hex");
}
// Before this change the digest used the supplier's input order. Reuse old
// evidence only if the complete old digest matches, without extending expiry.
function matchesFingerprint(row, key) {
  return key === fingerprint(row) || key === fingerprint(row, true);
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

// The brand can update its legal or product details without changing any
// option price. That should wake a negative result, unlike a stock change.
const disclosureKey = row => createHash("sha256").update(
  typeof row.description === "string" ? row.description : "",
).digest("hex");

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
    !matchesFingerprint(row, stamp.key) ||
    (stamp.disclosureKey && stamp.disclosureKey !== disclosureKey(row))
  )
    return;
  const values = new Map(stamp.values);
  if (values.size !== stamp.values.length) return;
  for (const id of stamp.conflicts || []) values.delete(String(id));
  return values;
}

function corroborated(row, source, now) {
  const stamp = row.pageMrp;
  if (!usable(row,source) || !Number.isFinite(stamp?.checkedAt) ||
      !Number.isFinite(stamp.expires) || stamp.checkedAt > now || stamp.expires <= now ||
      stamp.expires - stamp.checkedAt > day || !matchesFingerprint(row, stamp.key) ||
      (stamp.disclosureKey && stamp.disclosureKey !== disclosureKey(row)) ||
      !Array.isArray(stamp.matches) || stamp.conflicts?.length) return false;
  const ids = new Set(stamp.matches);
  return row.variants.every(v=>ids.has(String(v.id)));
}

function extract(html, row, now = Date.now(), recordConflicts = false) {
  const values = new Map(), matches = new Set(), conflicts = new Set();
  let sharedPrice, groupConflict = false;
  const variants = new Map(row.variants.map((v) => [v.sku, v]));
  let expires = now + day;
  // JSON-LD can use a type array, an absolute schema.org type, or a
  // relative variant URL. Match the canonical URL exactly after resolution.
  const type = (node, name) => [node?.["@type"]].flat().some(t =>
    [name, "https://schema.org/" + name, "http://schema.org/" + name].includes(t));
  function matchesUrl(link, url) {
    if (typeof link !== "string" || !link) return false;
    try {
      const href = new URL(link, row.url).href;
      if (href === url) return true;
      const scoped = shopifyVariantLink(href);
      return Boolean(scoped && scoped.product + "?variant=" + scoped.variant === url);
    } catch {
      return false;
    }
  }
  // An official JSON-LD product group can carry a PropertyValue rather
  // than prose. Accept only a standalone declaration with explicit scope,
  // checked by the same grammar, SKU, price and identity rules as prose.
  function propertyCeilings(group) {
    const prices = [];
    for (const prop of [group.additionalProperty].flat()) {
      if (!type(prop, "PropertyValue") || typeof prop.name !== "string" ||
          !["string", "number"].includes(typeof prop.value) ||
          !/\ball\b/i.test(prop.name) ||
          /[<>&]/.test(String(prop.value)) || /[<>]/.test(prop.name) ||
          Object.keys(prop).some(k =>
            !["@type","name","value","priceCurrency","currency","unitText"].includes(k))) continue;
      const currencies = [prop.priceCurrency, prop.currency, prop.unitText].filter(code => code != null);
      if (currencies.some(code => code !== "INR")) continue;
      const value = String(prop.value).trim();
      const unit = currencies.length && /^\d/.test(value) ? "INR " : "";
      const line = prop.name.trim().replaceAll("&", "&amp;") + ": " + unit + value;
      const ceiling = sharedProductPrice(row, line);
      if (ceiling) prices.push(ceiling);
    }
    return prices;
  }
  function groupCeiling(group, ids) {
    if (group.hasVariant.length !== row.variants.length ||
        !row.variants.every(v => ids.has(String(v.id))) ||
        group.sku || group.size || group.color || group.colour ||
        group.validFrom || group.validThrough || group.priceValidUntil ||
        group.eligibleCustomerType || group.eligibleQuantity ||
        [group.currency, group.currencyCode, group.currency_code, group.priceCurrency, group.price_currency]
          .some(code => code != null && code !== "INR")) return;
    try {
      const declarations = propertyCeilings(group);
      const ceiling = sharedProductPrice(row, group.description) || declarations[0];
      if (!ceiling) return;
      if (group.hasVariant.some(v => v.eligibleCustomerType || v.eligibleQuantity ||
          v.validThrough || v.validFrom || v.priceValidUntil)) return;
      if ([group, ...group.hasVariant, ...group.hasVariant.flatMap(v => v.offers)].some(item =>
        item.ineligibleRegion != null || (item.eligibleRegion != null && item.eligibleRegion !== "IN")
      )) return;
      // A bare value on a group could just be the default selection. Never
      // use it to grant a sale, but do flag a conflicting explicit ceiling.
      if ((sharedPrice && sharedPrice !== ceiling) ||
          declarations.some(other => other !== ceiling) ||
          amounts(group).some(other => amount(other) !== ceiling)) groupConflict = true;
      sharedPrice = ceiling;
    } catch (error) {
      if (!recordConflicts) throw error;
      groupConflict = true;
    }
  }
  function inspect(p) {
    if (!type(p, "Product")) return;
    const v = variants.get(p.sku);
    if (!v) return;
    const list = [p.offers].flat();
    if (list.length !== 1 || !type(list[0], "Offer")) return;
    const offer = list[0];
    // Only recognize a product-scoped declaration by exact public variant
    // URL AND SKU. Ignore recommendations and the default product's price.
    const url = row.url + "?variant=" + v.id;
    if (
      !matchesUrl(p.url || offer.url, url) ||
      (offer.url && !matchesUrl(offer.url, url)) ||
      (offer.sku && offer.sku !== v.sku) ||
      [p, offer].some(item =>
        [item.color, item.colour].some(color => color != null && color !== v.color) ||
        (item.size != null && item.size !== v.size) ||
        [item.currency, item.currencyCode, item.currency_code, item.priceCurrency, item.price_currency]
          .some(code => code != null && code !== "INR")) ||
      offer.priceCurrency !== "INR" ||
      !offer.price || restrictedPrice(p, offer) || offer.eligibleCustomerType || offer.eligibleQuantity ||
      offer.membershipPointsEarned || offer.validForMemberTier || offer.priceSpecification?.validForMemberTier
    )
      return;
    // Both cutoffs apply. A later priceValidUntil must not override an
    // expired offer, and a malformed date cannot prove a current price.
    const ends = [offer.priceValidUntil, offer.validThrough].filter(t => t != null);
    if (ends.some(t => typeof t !== "string" || !(Date.parse(t) > now)) ||
        (offer.validFrom != null && (typeof offer.validFrom !== "string" ||
          !(Date.parse(offer.validFrom) <= now)))) return;
    const id = String(v.id);
    expires = Math.min(expires, ...ends.map(t => Date.parse(t)));
    if (conflicts.has(id)) return;
    try {
      if (!conflictingGtin(v, p, offer) && hundredths(offer.price, "page price", 1e10) ===
          hundredths(v.sourcePrice, "source price", 1e10)) {
        const found = [...amounts(p), ...amounts(offer)];
        for (const description of [p.description, offer.description]) {
          const explicit = label(description);
          if (explicit) found.push(explicit);
        }
        for (const value of found) {
          const price = amount(value);
          if (values.has(id) && values.get(id) !== price)
            throw Error("Conflicting variant MRP declarations.");
          values.set(id, price);
        }
        matches.add(id);
        return id;
      }
    } catch (error) {
      if (!recordConflicts) throw error;
    }
    // A contradictory or malformed declaration for this exact variant
    // invalidates previous evidence. It is not a transient transport error.
    conflicts.add(id);
    values.delete(id);
    matches.delete(id);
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
        if (type(node, "ProductGroup")) {
          if (
            (typeof node.productGroupID !== "string" && !Number.isSafeInteger(node.productGroupID)) ||
            shopifyId(node.productGroupID, "Product", "shopify") !== String(row.id) ||
            !matchesUrl(node.url, row.url) ||
            restrictedPrice(node) || !Array.isArray(node.hasVariant)
          )
            continue;
          // A ProductGroup can declare an explicit MRP for all variants.
          // Require every exact INR offer in this group. A matching child
          // from a second script cannot complete an unrelated partial group.
          groupCeiling(node, new Set(node.hasVariant.map(inspect)));
        } else if (type(node, "Product") && matchesUrl(node.url, row.url) && node.offers) {
          // A parent SKU, description or MRP may belong to the default option only.
          // Both a single Offer and an array are valid JSON-LD. Require the
          // child's own SKU, variant URL and INR price in either representation.
          if (restrictedPrice(node)) continue;
          for (const offer of [node.offers].flat()) {
            if (!Array.isArray(node.offers) && node.sku && node.sku !== offer?.sku) continue;
            inspect({"@type":"Product", sku:offer?.sku, url:offer?.url, offers:offer,
              color:offer?.color, size:offer?.size});
          }
        } else inspect(node);
      }
    }
  }
  const panel = require("./manufacturerPrice").manufacturerPrice(html, row, matches);
  if (panel && sharedPrice && panel !== sharedPrice) groupConflict = true;
  const declared = panel || sharedPrice;
  if (declared || groupConflict) {
    for (const variant of row.variants) {
      const id = String(variant.id);
      if (conflicts.has(id)) continue;
      if (groupConflict || (values.has(id) && values.get(id) !== declared)) {
        values.delete(id);
        matches.delete(id);
        conflicts.add(id);
        continue;
      }
      values.set(id, declared);
      matches.add(id);
    }
  }
  return {
    manufacturerChecked: true,
    manufacturerRevision,
    disclosureKey: disclosureKey(row),
    attemptedAt: now,
    outcome: conflicts.size ? "conflict" : values.size ? "evidence" : "missing",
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
  return extract(result.buffer.toString("utf8"), row, Date.now(), true);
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
      // An offer page can have corroborated selling prices without a
      // recorded manufacturer check. Never replace a current page with
      // older evidence, including negative results and conflicts.
      const direct = row.offerPage && row.pageMrp;
      const saved = direct || cache.get(String(row.id))?.pageMrp;
      if (saved?.retryAfter > now && !matchesFingerprint(row, saved.key)) {
        row.pageMrp = {
          key: fingerprint(row), disclosureKey: disclosureKey(row), values: [],
          outcome: "failed", attemptedAt: saved.attemptedAt, retryAfter: saved.retryAfter,
        };
        continue;
      }
      if (saved && matchesFingerprint(row, saved.key)) {
        const changed = saved.disclosureKey && saved.disclosureKey !== disclosureKey(row);
        // A disclosure change invalidates old prices, but cannot bypass the
        // partner retry window after a failed retrieval.
        row.pageMrp = changed ? {
          key: saved.key, disclosureKey: disclosureKey(row), values: [],
          conflicts: saved.conflicts || [],
          ...(saved.retryAfter > now ? {
            outcome: "failed", attemptedAt: saved.attemptedAt, retryAfter: saved.retryAfter,
          } : {}),
        } : saved;
        if (saved.retryAfter > now) continue;
        if (changed) {
          pending.push(row);
          continue;
        }
        const lifetime = Math.min(day, saved.expires - saved.checkedAt);
        const refreshAt = saved.conflicts?.length
          ? Math.min(saved.expires, saved.checkedAt + 3600000)
          : saved.expires - ((saved.values?.length || saved.matches?.length) ? lifetime / 4 : 0);
        // Old records could carry exact retail matches without ever
        // checking manufacturer disclosures. Revisit once within budget.
        const revisit = saved.outcome === "missing" &&
          saved.manufacturerRevision !== manufacturerRevision;
        if (!revisit && saved.manufacturerChecked === true && saved.disclosureKey &&
            ["evidence", "missing", "conflict"].includes(saved.outcome) &&
            Number.isFinite(saved.attemptedAt) && saved.attemptedAt <= now &&
            saved.version === 2 && saved.checkedAt <= now &&
            saved.expires - saved.checkedAt <= day && refreshAt > now) continue;
      }
      pending.push(row);
    } catch {
      /* Leave invalid rows to normal validation. */
    }
  }
  // Prioritize the nearest expiry, including retail corroboration that
  // does not carry an MRP. Use the previous check to break ties so one
  // broken item cannot monopolize the limited page budget.
  function priority({pageMrp: proof}) {
    if (!(proof?.expires > now) || proof.outcome === "failed" ||
        (!proof.values?.length && !proof.matches?.length)) return Infinity;
    return proof.expires || 0;
  }
  const budget = source.interval >= 60 ? 3 : source.syncPrice ? 5 : 1;
  const last = row => row.pageMrp?.attemptedAt || row.pageMrp?.checkedAt || 0;
  // First protect expiring evidence. A changed disclosure or a recent
  // finding in a private preview can justify a prompt new official read,
  // but can never supply a live price. Rotate older and untried rows too.
  const hinted = row => cache.get(String(row.id))?.recheck === true ||
    (row.pageMrp?.checkedAt == null && !!row.pageMrp?.disclosureKey);
  const stock = row => row.variants.some(v => v.availability === true || v.stock > 0);
  pending.sort((a, b) => priority(a) - priority(b) ||
    Number(hinted(b)) - Number(hinted(a)) ||
    Number(stock(b)) - Number(stock(a)) || last(a) - last(b));
  // Reserve one slot for the least recently attempted page on busy
  // batches. A failed fetch must move behind never checked items.
  if (pending.length > budget) {
    const oldest = pending.reduce((a, b) => last(a) <= last(b) ? a : b);
    const index = pending.indexOf(oldest);
    if (index > (budget === 1 ? 0 : 1)) {
      pending.splice(index, 1);
      pending.splice(budget === 1 ? 0 : 1, 0, oldest);
    }
  }
  for (const row of pending.slice(0, budget)) {
    if (Date.now() - now > 4500) break;
    try {
      row.pageMrp = await check(row, source, reader);
    } catch (error) {
      // Respect a whole-site throttle before making any further requests.
      if (error.retryAfterMs != null || error.httpStatus === 429) throw error;
      row.pageMrp = {
        ...(row.pageMrp || {
          key: fingerprint(row),
          values: [],
          disclosureKey: disclosureKey(row),
        }),
        attemptedAt: Date.now(),
        outcome: "failed",
        retryAfter: now + 3600000,
      };
      // Move past a single missing or prohibited URL. A site-wide
      // network or permissions error stops probing this source.
      if (![404, 410].includes(error.httpStatus) && error.code !== "ROBOTS_DENIED") break;
    }
  }
}
module.exports = { manufacturerRevision, fingerprint, matchesFingerprint, usable, corroborated, extract, readCache, verifyLive, enrichPrices };
