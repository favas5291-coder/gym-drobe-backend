"use strict";

// Keep this ledger in the job's existing staged page / cursor. The cursor
// advances only after the consumer commits its rows. No memory-only queue,
// extra DB writes during the network read, or second writer for a listing.
const { createHash } = require("node:crypto");
const { canonicalUrl } = require("./identity");
const { secureUrl } = require("./access");
const hash = value => createHash("sha256").update(String(value)).digest("base64url").slice(0, 22);
const token = row => row?.id == null || row.id === "" ? null : hash(row.id);
function usableAddress(value, origin) {
  if (typeof value !== "string" || !value.trim()) return;
  try {
    const url = new URL(canonicalUrl(value, origin));
    // Never follow an action, even when disguised as a product link.
    if (/(?:^|\/)(?:cart|account|login|checkout|orders?|logout|admin|wp-admin|customer|password|payment|wishlist|add-to-cart)(?:\/|$)/i.test(decodeURIComponent(url.pathname)) ||
        [...url.searchParams.keys()].some(k => /(?:cart|checkout|token|secret|password|action|auth|session|signat|nonce|email|customer)/i.test(k))) return;
    return url.href;
  } catch { return; }
}

function continuation(value, origin) {
  const url = secureUrl(value, origin);
  if (!usableAddress(url, origin)) throw Error("Unsafe catalogue continuation.");
  return url;
}

function issue(state, reason) {
  state.skipped = (state.skipped || 0) + 1;
  state.reasons ??= {};
  state.reasons[reason] = (state.reasons[reason] || 0) + 1;
}
function incomplete(row, source) {
  const shopify = source.platform === "shopify";
  const rendered = row?.renderedDraft && row.publicationRestricted && !row.renderInspection?.incomplete;
  if (row?.discontinued === true) return false;
  if (!row?.name || row.unsupported || (!source.privateDraft && (!row.images?.length || !row.currency)) ||
      row.missingVariants || (shopify && !row.variants?.length)) return true;
  const offers = row.variants ?? [row];
  const ids = new Set();
  return !Array.isArray(offers) || !offers.length || offers.some(v => {
    if (!v || !["number","string"].includes(typeof v.sourcePrice) ||
        !/^\d+(?:\.\d{1,2})?$/.test(String(v.sourcePrice)) || Number(v.sourcePrice) <= 0 ||
        (typeof v.availability !== "boolean" && v.stock == null && !(rendered && typeof v.observedAvailability === "boolean"))) return true;
    if (shopify && !Number.isSafeInteger(v.id) && !(rendered && /^\d+$/.test(v.id) && Number.isSafeInteger(Number(v.id)))) return true;
    if (v.id != null && ids.has(String(v.id))) return true;
    if (v.id != null) ids.add(String(v.id));
    return false;
  });
}

function start() {
  return { version: 1, ids: [], urls: [], tickets: [], tokens: [], passes: 0 };
}

function eligible(source, job) {
  if (source.credential || source.paused || job?.activeOnly || job?.existingOnly ||
      job?.remaining || !["shopify", "woocommerce", "magento", "feed"].includes(source.platform)) return false;
  // An explicitly configured integration is not permission to expand its
  // catalogue to everything sold on the supplier's domain.
  if (source.feed && !source.privateDraft) return false;
  return source.privateDraft || job?.mode === "import" ||
    (job?.mode === "prepare" && job.verifyScope === "catalogue");
}

function transition(coverage, source, incompleteBulk = false) {
  const pages = coverage.tickets.map(t => t.url);
  const maps = source.feed && !incompleteBulk ? [] : [secureUrl("/sitemap.xml", source.origin)];
  coverage.initial = coverage.ids.length;
  delete coverage.bulk;
  delete coverage.tokens;
  return {
    pageFormats: 3, pages, maps, seen: [], done: [], checked: 0,
    found: coverage.ids.length, skipped: coverage.skipped || 0,
    reasons: coverage.reasons || {}, coverage,
  };
}

// A recovery must match the original canonical URL, ID and all known option
// identifiers. Refuse a different product now occupying a reused handle.
function ticket(row, url, source) {
  const request = { url, id: token(row), sku: row.sku, brand: row.brand,
    variantCount: row.expectedVariantCount, choices:row.expectedChoices,
    variants: Array.isArray(row.variants) ? row.variants.filter(Boolean).map(v =>
      [v.id, v.sku, v.color, v.size, v.barcode]) : [] };
  // Only a private import can retain unverified candidate facts after an
  // item-level miss. Do not copy arbitrary supplier content into a cursor.
  if (source.privateDraft && row.name) {
    try {
      const draft = require("./privateCatalogue").facts(row, source.origin);
      request.draft = { ...draft.facts, id:row.id, url:draft.url,
        variants:draft.options, unsupported:true, publicationRestricted:true, fulfillmentReady:false };
    } catch { /* No usable candidate. The inspection may still recover it. */ }
  }
  return request;
}
function fallback(source, state, url) {
  const draft = source.privateDraft && state.requests?.get(url)?.draft;
  if (!draft) return [];
  state.found = (state.found || 0) + 1;
  return [draft];
}
function matches(request, row) {
  if (!request) return true;
  if ((request.id && request.id !== token(row)) ||
      (request.sku && request.sku !== row.sku) ||
      (request.brand && request.brand !== row.brand)) return false;
  if (request.variantCount != null && row.variants?.length !== request.variantCount) return false;
  if (request.choices?.some(([key,value]) => !row.variants?.some(v => v[key] === value))) return false;
  if (!request.variants.length) return true;
  if (!Array.isArray(row.variants)) return false;
  const byId = new Map(row.variants.map(v => [String(v.id), v]));
  const bySku = new Map(row.variants.map(v => [v.sku, v]));
  if (new Set(row.variants.filter(v => v.sku).map(v=>v.sku)).size !== row.variants.filter(v=>v.sku).length)
    return false;
  return request.variants.every(([id,sku,color,size,barcode]) => {
    const candidate = id != null ? byId.get(String(id)) : sku && bySku.get(sku);
    return candidate && (!sku || candidate.sku === sku) &&
      (!color || candidate.color === color) && (!size || candidate.size === size) &&
      (!barcode || candidate.barcode === barcode);
  });
}

function bulk(source, coverage, result) {
  const urls = new Set(coverage.urls), ids = new Set(coverage.ids);
  const pending = new Map(coverage.tickets.map(t => [hash(t.url),t.id]));
  const known = new Map(coverage.ids.map((id,i)=>[id,coverage.urls[i]]));
  const rows = [];
  let duplicates = 0;
  let added = 0;
  if (Number.isSafeInteger(result.total) && result.total >= 0) {
    if (coverage.total != null && coverage.total !== result.total) issue(coverage, "inconsistentTotal");
    coverage.total = result.total;
  }
  for (const raw of result.rows) {
    const url = usableAddress(raw?.url, source.origin);
    if (!url && !raw?.discontinued) { issue(coverage, "identity"); continue; }
    const address = hash(url || "withdrawn:" + raw.id);
    const id = token(raw) || address;
    if (ids.has(id) || urls.has(address) || pending.has(address)) {
      if (known.get(id) !== address && pending.get(address) !== id) issue(coverage, "identity");
      else duplicates++;
      continue;
    }
    if (incomplete(raw, source)) {
      if (url && (source.privateDraft || token(raw) || raw.sku) && !raw.publicationRestricted &&
          !raw.conditionalPrice && !raw.discontinued && !raw.stockRestriction) {
        coverage.tickets.push(ticket(raw,url,source));
        pending.set(address,id);
        added++;
      } else issue(coverage, "incompleteItem");
      continue;
    }
    rows.push(raw);
    ids.add(id);
    urls.add(address);
    known.set(id,address);
    added++;
  }
  coverage.ids = [...ids];
  coverage.urls = [...urls];
  coverage.passes++;
  if (ids.size + pending.size > 50000) throw Error("Catalogue traversal limit reached.");
  let next;
  if (result.next && added && !coverage.tokens.includes(hash(result.next))) {
    coverage.tokens.push(hash(result.next));
    coverage.bulk = result.next;
    next = { coverage };
  } else {
    if (result.next) issue(coverage, "repeatedPage");
    // A successful but short public response can still omit whole products.
    // Reconcile its advertised product URLs against the permitted index.
    const short = coverage.total != null && coverage.total > ids.size + pending.size;
    if (pending.size || short || (!source.feed && (coverage.total == null || result.next)))
      next = transition(coverage, source, short);
  }
  return { ...result, rows, method:"bulk", duplicates,
    ...(coverage.skipped && { discoveryMethod:"bulk", skipped:coverage.skipped, reasons:coverage.reasons }),
    ...(coverage.total != null && {total:coverage.total}),
    next: next ? JSON.stringify(next) : null };
}

function recovered(source, state, url, products) {
  const coverage = state.coverage;
  if (!coverage) {
    if (products.some(p => p.renderInspection?.incomplete || p.unsupported)) issue(state,"incompleteItem");
    return products;
  }
  const target = state.requests.get(url);
  if (products.length !== 1 || usableAddress(products[0]?.url, source.origin) !== url ||
      !matches(target, products[0])) throw Error("Unmatched product");
  const row = products[0];
  if (target && (row.renderInspection?.incomplete || incomplete(row, source))) throw Error("Cannot verify variant data.");
  if (row.renderInspection?.incomplete || row.unsupported) issue(state,"incompleteItem");
  const id = token(row) || hash(url);
  if (state.identities.has(id)) throw Error("Conflicting variant identities.");
  state.identities.add(id);
  coverage.ids.push(id);
  return products;
}
function prepare(state) {
  if (!state.coverage) return;
  // Rebuild these indexes once per checkpoint. They must not be serialized.
  Object.defineProperties(state, {
    addresses: {value:new Set(state.coverage.urls)},
    identities: {value:new Set(state.coverage.ids)},
    requests: {value:new Map(state.coverage.tickets.map(t => [t.url,t]))},
  });
}
module.exports = { hash, usableAddress, continuation, eligible, issue, start, transition, bulk, prepare, recovered, fallback };
