"use strict";
const { fetchPage } = require("./crawl");
const gaps = require("./catalogueGaps");

const individual = pathname => /\/(?:products?|p)\/[^/]+\/?$/i.test(pathname);
function catalogueLinks(html, pageUrl, origin, onDuplicate) {
  const links = new Set();
  const add = (href,next) => {
    if (typeof href !== "string" || !href.length || href.length > 2048) return;
    try {
      const address = gaps.usableAddress(new URL(href.replaceAll("&amp;", "&"), pageUrl).href, origin);
      if (!address) return;
      const url = new URL(address);
      if (next || /\/(?:collections?|categories|category|product-category|shop|products?|p)(?:\/|$)/i.test(url.pathname))
        if (links.has(url.href)) onDuplicate?.(url.pathname);
        else links.add(url.href);
    } catch { /* A broken or cross-origin link is not a catalogue route. */ }
  };
  for (const [tag] of html.matchAll(/<(?:a|link)\b[^>]{1,2048}>/gi))
    add(tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1], /\brel=["']next["']/i.test(tag));
  for (const script of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      for (const root of [].concat(JSON.parse(script[1])))
        for (const list of [].concat(root?.["@graph"] || root))
          if (list?.["@type"] === "ItemList" && Array.isArray(list.itemListElement))
            for (const item of list.itemListElement)
              add(item?.url || item?.item?.url || item?.item, false);
    } catch { /* Invalid merchandising metadata does not invalidate other links. */ }
  }
  return [...links];
}

// Only anonymous, same-address, cacheable public HTML with a strong ETag.
// Revalidate on each private run. Never reuse this cache to refresh live
// prices, stock, purchase approval or checkout, even after a successful 304.
const saved = new Map();
async function readHtml(source, url, reader) {
  const allowed = source.privateDraft && !source.credential && !new URL(url).search;
  const record = allowed && saved.get(url);
  const etag = record?.until > Date.now() ? record.etag : undefined;
  const result = await fetchPage(source,url,["text/html","application/xhtml+xml"],reader,etag);
  if (allowed) saved.delete(url);
  if (result.url && result.url !== url) throw Error("Moved product");
  if (result.notModified) {
    if (!etag || result.etag !== etag || result.url !== url)
      throw Error("Cannot verify the product representation.");
    if (result.cacheable !== false) saved.set(url,record);
    return record.html;
  }
  const html = result.buffer.toString();
  if (allowed && result.url === url && result.cacheable !== false && result.buffer.length <= 250000 &&
      /^"[!#-~]{1,256}"$/.test(result.etag)) {
    if (saved.size >= 24) saved.delete(saved.keys().next().value);
    saved.set(url,{html,etag:result.etag,until:Date.now()+300000});
  }
  return html;
}

async function extractProduct(html,url,source,structured) {
  const rows = require("./supplementPage").extract(html,url,structured(html,url));
  if(rows[0]?.sourceFormat==="public-option-tree") return rows;
  const renderer = require("./renderedPage");
  if (!rows.length || renderer.needsInspection?.(rows)) {
    const verified = await renderer.inspect(html,url,source,structured);
    if (verified.length) return verified;
  }
  return rows;
}

async function collectionPage(source, state, reader, structured) {
  const url = state.pending.shift();
  const isProduct = individual(new URL(url).pathname);
  if (!state.addresses) gaps.prepare(state);
  state.seen.push(url);
  const known = new Set([...state.seen, ...state.pending]);
  let rows = [], duplicates = 0, recovered = 0;
  try {
    if (source.platform === "shopify" && isProduct) {
      rows = await require("./discovery").product(source, url, reader, state);
    } else {
      const html = await readHtml(source, url, reader);
      if (isProduct || state.direct && state.seen.length === 1)
        rows = await extractProduct(html,url,source,structured);
      // Listing-page metadata often describes a promoted item or the first
      // card. Never attach it to the collection's own URL.
      const route = new URL(url).pathname;
      if (!isProduct && (!rows.length || /\/(?:categories|collections?|shop)(?:\/|$)/i.test(route))) {
        rows = [];
        const count = path => { if (individual(path)) duplicates++; };
        for (const link of catalogueLinks(html, url, source.origin, count)) {
          if (known.has(link) || state.addresses?.has(gaps.hash(link))) {
            if (individual(new URL(link).pathname)) duplicates++;
            continue;
          }
          known.add(link);
          state.pending.push(link);
        }
      }
    }
    if (rows.length) {
      rows = gaps.recovered(source,state,url,rows);
      state.found = (state.found || 0) + rows.length;
      recovered = state.coverage ? rows.filter(p => !p.unsupported && !p.renderInspection?.incomplete).length : 0;
    } else if (isProduct) {
      gaps.issue(state,"unverifiedOffer");
      rows = gaps.fallback(source,state,url);
    }
  } catch(error) {
    // Back off at the whole origin for rate limits and temporary failures.
    // Do not repeat a permanently inaccessible category for every sibling.
    if (error.retryAfterMs != null || error.httpStatus === 429 ||
        !(error.code === "ROBOTS_DENIED" || [401,403,404,405,410,200].includes(error.httpStatus) ||
          /^(Moved product|Cannot verify|Conflicting variant|Unmatched product)/.test(error.message) ||
          error instanceof SyntaxError)) throw error;
    if (state.seen.length === 1 && !state.pending.length && !state.found) throw error;
    rows = gaps.fallback(source,state,url);
    gaps.issue(state, error.code === "ROBOTS_DENIED" ? "policy" : error.httpStatus
      ? "http" + error.httpStatus : "unverifiedOffer");
  }
  if (state.pending.length + state.seen.length > 10000)
    throw Error("Collection traversal limit reached. Connect a paginated partner feed.");
  if (!state.pending.length && !state.found && !state.skipped)
    throw Error("No product sitemap or accessible collection links. Connect an authorized product feed.");
  return { rows, method:"page", duplicates, recovered,
    discoveryMethod:"collections", skipped:state.skipped || 0, reasons:state.reasons || {},
    ...(state.coverage?.total != null && {total:state.coverage.total}),
    next: state.pending.length ? JSON.stringify(state) : null };
}
module.exports = { collectionPage, catalogueLinks, extractProduct, readHtml };
