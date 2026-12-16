"use strict";
const { gunzipSync } = require("node:zlib");
const { secureUrl } = require("./access");
const gaps = require("./catalogueGaps");
const { fetchPage, rules } = require("./crawl");

const excluded =
  /\/(?:blogs?|articles?|policies|pages|collections|categories|account|cart|checkout|search)(?:\/|$)/i;
const mapExcluded =
  /(?:^|[_/-])(?:agentic_discovery|articles?|blogs?|pages|collections|categories|policies)(?:[._/-]|$)/i;
const unavailable = (e) =>
  e.code === "ROBOTS_DENIED" || [404, 410, 405, 200].includes(e.httpStatus);
const connectionError = () =>
  Error("No supported catalogue found. Connect an authorized feed.");
function xml(buffer) {
  const bytes =
    buffer[0] === 31 && buffer[1] === 139
      ? gunzipSync(buffer, { maxOutputLength: 12000000 })
      : buffer;
  return require("./adapters").xmlTree(bytes.toString());
}

// Revalidate the actual sitemap on each scan. Never use a sitemap validator
// as evidence that a product price or stock level is unchanged. Keep at most
// 8 MB of anonymous XML (gzip stays compressed), with no stale-on-error path.
const maps = new Map();
const xmlTypes = [
  "application/xml", "text/xml", "application/rss+xml", "application/atom+xml",
  "application/gzip", "application/x-gzip",
];
async function readMap(source, url, reader) {
  const entry = !source.credential && maps.get(url);
  const etag = entry?.until > Date.now() ? entry.etag : undefined;
  const result = await fetchPage(source, url, xmlTypes, reader, etag);
  if (result.notModified) {
    if (result.cacheable === false || result.etag !== etag) maps.delete(url);
    if (!etag || result.etag !== etag || result.url !== url)
      throw Error("Cannot confirm the official sitemap response.");
    return xml(entry.bytes);
  }
  const root = xml(result.buffer);
  if (!source.credential) {
    maps.delete(url);
    if (result.url === url && result.buffer.length <= 1000000 &&
        /^"[!#-~]{1,256}"$/.test(result.etag)) {
      if (maps.size >= 8) maps.delete(maps.keys().next().value);
      maps.set(url, { etag: result.etag, bytes: result.buffer, until: Date.now() + 6 * 3600000 });
    }
  }
  return root;
}
function locations(root, source, state) {
  const index = root.name === "sitemapindex";
  if (!index && root.name !== "urlset") throw connectionError();
  const known = new Set(
    index ? [...state.seen, ...state.maps] : [...state.done, ...state.pages],
  );
  const candidates = [];
  for (const item of root.children) {
    const loc = item.children.find((c) => c.name === "loc")?.text.trim();
    if (!loc) continue;
    let url;
    try {
      url = new URL(secureUrl(loc, source.origin));
    } catch {
      continue;
    }
    if (index) {
      if (mapExcluded.test(url.pathname)) continue;
    } else {
      if (url.pathname === "/" || excluded.test(url.pathname)) continue;
      if (source.platform === "shopify" && url.search) continue;
      if (
        source.platform === "shopify" &&
        !/^\/products\/[^/]+\/?$/.test(url.pathname)
      )
        continue;
      url.pathname = url.pathname.replace(/\/$/, "");
    }
    if (!index) {
      const address = gaps.usableAddress(url.href,source.origin);
      if (!address) continue;
      url = new URL(address);
    }
    if (known.has(url.href) || (!index && state.addresses?.has(gaps.hash(url.href)))) {
      if (!index) state.duplicates = (state.duplicates || 0) + 1;
      continue;
    }
    known.add(url.href);
    const date = Date.parse(
      item.children.find((c) => c.name === "lastmod")?.text,
    );
    candidates.push({
      url: url.href,
      changed: Number.isFinite(date) && date <= Date.now() ? date : 0,
    });
  }
  if (known.size > (index ? 500 : 50000)) throw connectionError();
  // Prioritize recent changes, never use lastmod as stock or price evidence.
  if (!index) candidates.sort((a, b) => b.changed - a.changed);
  for (const entry of candidates)
    state[index ? "maps" : "pages"].push(entry.url);
}

async function product(source, url, reader, state) {
  const { liveProduct, structured } = require("./adapters");
  if (source.platform === "shopify") {
    const path = new URL(url).pathname;
    const { policy } = await rules(source, reader);
    if (policy.isAllowed(url, "GymDrobePartnerImporter") === false)
      throw Object.assign(Error("Excluded product"), { code: "ROBOTS_DENIED" });
    const guarded = async (s, address, types) => {
      const result = await fetchPage(s, address, types, reader);
      if (result.url && result.url !== secureUrl(address, s.origin))
        throw Error("Moved product");
      return result;
    };
    if (state.hydrogen)
      return [await require("./shopifyPage").readPage(source, url, reader)];
    // Read both official representations. Stock observations grant no sale rights.
    let row;
    try {
      row = await liveProduct(
        source,
        { source: { inventoryUrl: path + ".json" } },
        guarded,
        true,
      );
    } catch (e) {
      if (e.httpStatus !== 404) throw e;
      const item = await require("./shopifyPage").readPage(source, url, reader);
      if (item.hydrogen) state.hydrogen = true;
      return [item];
    }
    if (row.url !== url || !row.id || !row.variants?.length)
      throw Error("Unmatched product");
    row.sitemapProduct = true;
    // A successful two-endpoint match confirms current retail input only.
    // It cannot supply a missing MRP or turn on checkout.
    const { usable, fingerprint } = require("./pageMrp");
    if (usable(row, source))
      row.offerProof = { key: fingerprint(row), checkedAt: Date.now() };
    return [row];
  }
  const {readHtml,extractProduct} = require("./collectionPages");
  return extractProduct(await readHtml(source,url,reader), url, source, structured);
}

// A v2 private scan stored counts instead of rejected URLs. When all
// skipped pages were option/product-type mismatches, rebuild the remaining
// work from the permitted sitemap, keeping every already imported URL.
// Never replay access denials, throttles, or a partially committed page.
async function upgradeCursor(source, job, readCompleted) {
  const cursor = job.cursor;
  if (!source.awaitingPublication || job.discoveryMethod !== "sitemap" ||
      source.platform !== "shopify" || job.failed || !cursor?.startsWith("{"))
    return cursor;
  const state = JSON.parse(cursor);
  if (state.pageFormats !== 2 || !state.hydrogen || !state.reasons?.variant ||
      state.maps?.length || !state.seen?.length || state.seen.length > 20 ||
      state.checked !== state.found + state.skipped || state.found !== job.discovered ||
      state.skipped !== state.reasons.variant + (state.reasons.specialProduct || 0) ||
      state.found > 5000) return cursor;
  const done = await readCompleted();
  if (done.length !== state.found || new Set(done).size !== state.found ||
      !done.every(url => typeof url === "string" && url.startsWith(source.origin + "/products/")))
    return cursor;
  return JSON.stringify({
    pageFormats: 3, hydrogen: true, maps: [state.seen[0]], seen: [],
    done, checked: 0, pages: state.pages || [], found: state.found, skipped: 0, reasons: {},
  });
}
async function sitemap(source, cursor, reader, job) {
  const { structured } = require("./adapters");
  const state = cursor
    ? JSON.parse(cursor)
    : {
        pageFormats: 3,
        maps: [
          secureUrl(
            source.platform === "bigcommerce"
              ? "/xmlsitemap.php"
              : "/sitemap.xml",
            source.origin,
          ),
        ],
        pages: [],
        seen: [],
        done: [],
        found: 0,
        skipped: 0,
      };
  // A partially scanned legacy cursor may have discarded every HTML product
  // because Ajax returned 404. Replay once only when no product was imported.
  if (!state.pageFormats && !state.found && state.skipped &&
      state.skipped === state.reasons?.http404 && source.platform === "shopify")
    return sitemap(source, null, reader, job);
  state.done ??= [];
  state.found ??= 0;
  state.skipped ??= 0;
  state.reasons ??= {};
  function skip(error) {
    const reason =
      error.code === "ROBOTS_DENIED"
        ? "policy"
        : /product type/.test(error.message) ? "specialProduct"
        : /photographs/.test(error.message) ? "media"
        : error.httpStatus
          ? "http" + error.httpStatus
          : /currency/.test(error.message)
            ? "currency"
            : /price match/.test(error.message)
              ? "priceMismatch"
              : /variant/.test(error.message)
                ? "variant"
                : /Moved|Unmatched/.test(error.message)
                  ? "identity"
                  : error instanceof SyntaxError
                    ? "invalidResponse"
                    : "unverifiedOffer";
    state.reasons[reason] = (state.reasons[reason] || 0) + 1;
    state.skipped++;
  }
  gaps.prepare(state);
  state.duplicates = 0;
  if (state.pending)
    return require("./collectionPages").collectionPage(
      source,
      state,
      reader,
      structured,
    );
  if (state.maps.length) {
    const url = secureUrl(state.maps.shift(), source.origin);
    state.seen.push(url);
    try {
      locations(await readMap(source, url, reader), source, state);
    } catch (e) {
      if (e.retryAfterMs != null || [401,403,429].includes(e.httpStatus)) throw e;
      if (!unavailable(e) && !/No supported catalogue|[Ii]nvalid xml|[Uu]nclosed tag/.test(e.message)) throw e;
      if (!cursor && source.platform === "bigcommerce")
        return sitemap({ ...source, platform: "sitemap" }, null, reader);
      if (state.seen.length === 1 && !state.maps.length && !source.credential &&
          (!cursor || state.coverage)) {
        // A missing optional index is not an empty catalogue. Continue with
        // the brand's permitted links, including known incomplete items.
        state.pending = [...state.pages, source.origin + "/"];
        state.pages = [];
        state.seen = [];
        return require("./collectionPages").collectionPage(source,state,reader,structured);
      }
      skip(e);
    }
  }
  const rows = [];
  let recovered = 0;
  const start = Date.now();
  const policy = (await rules(source, reader)).policy;
  // Amortize the inventory/pricing lease handoff. Hydrogen needs one
  // request per item, standard Shopify needs two plus up to five separate
  // MRP reads per batch. Keep every individual crawl reservation and give
  // explicit slow-crawl sites only one item per lease.
  const standard =
    source.platform === "shopify" &&
    !policy.getCrawlDelay("GymDrobePartnerImporter");
  const pairedLimit = source.syncPrice === false || source.interval >= 60 ? 3 : 5;
  if (standard && !state.maps.length && !state.checked && !state.done.length && state.pages.length)
    await require("./linkedPages").plan(source, job, state);
  // A separate pricing batch lets the worker recheck prior approval and
  // identity transactionally, without changing normal sitemap discovery.
  const rechecking = !state.pages.length && Boolean(state.rechecks?.length);
  const pending = rechecking ? state.rechecks : state.pages;
  let bytes = 0;
  for (
    let i = 0;
    i < (standard ? (state.hydrogen ? 10 : pairedLimit) : 1) &&
    bytes < 1000000 &&
    !state.maps.length &&
    pending.length &&
    Date.now() - start < 10000;
    i++
  ) {
    const url = pending.shift();
    state.done.push(url);
    try {
      const items = rechecking
        ? [await require("./linkedPages").recheck(source, job, url, reader)]
        : await product(source, url, reader, state);
      const products = gaps.recovered(source,state,url,items);
      if (!products.length && /\/(?:products?|p)\/[^/]+$/i.test(new URL(url).pathname))
        throw Error("Cannot verify this product.");
      bytes += Buffer.byteLength(JSON.stringify(products));
      rows.push(...products);
      if (state.coverage) recovered += products.filter(p=>!p.unsupported && !p.renderInspection?.incomplete).length;
      state.found += products.length;
    } catch (e) {
      // Respect throttling and access errors. Resume this checkpoint on transient failures.
      if (e.retryAfterMs != null || e.httpStatus === 429 ||
          ([401,403].includes(e.httpStatus) && !state.coverage))
        throw e;
      if (
        !unavailable(e) && ![401,403].includes(e.httpStatus) &&
        !(e instanceof SyntaxError) &&
        !/^(Cannot verify|Conflicting variant|Moved product|Unmatched product)/.test(
          e.message,
        )
      )
        throw e;
      skip(e);
      rows.push(...gaps.fallback(source,state,url));
    }
  }
  const more = state.maps.length || state.pages.length || state.rechecks?.length;
  if (!more && !state.found) throw Object.assign(connectionError(),{
    discoverySummary:{discoverySkipped:state.skipped, discoveryReasons:state.reasons, discoveryMethod:"sitemap"}
  });
  // Once the index is exhausted only a count of completed URLs is needed.
  if (!state.maps.length) {
    state.checked = (state.checked || 0) + state.done.length;
    state.done = [];
  }
  return {
    rows, method:"page", duplicates:state.duplicates || 0,
    recovered,
    ...(rechecking ? { rechecking: true } : {}),
    discoveryMethod: "sitemap",
    skipped: state.skipped,
    reasons: state.reasons,
    ...(state.coverage?.total != null ? {total:state.coverage.total} :
      source.platform === "shopify" && !state.maps.length
        ? { total: (state.coverage?.initial || 0) + state.checked + state.pages.length + (state.rechecks?.length || 0) }
        : {}),
    next: more ? JSON.stringify(state) : null,
  };
}
module.exports = { product, upgradeCursor, sitemap, unavailable, locations, xml };
