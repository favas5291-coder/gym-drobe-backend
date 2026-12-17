"use strict";
const crypto = require("node:crypto");
const { key, amount, current, shopifyId, shopifyVariantLink, isMrpField } = require("./mrp");
const { secureUrl, encrypt, decrypt } = require("./access");
const { canonicalUrl } = require("./identity");
const { MrpBook, Listing } = require("../../models/PartnerImport");
const TYPES = [
  "text/csv",
  "application/csv",
  "application/json",
  "application/xml",
  "text/xml",
  "application/rss+xml",
];
const purpose = (id) => "supplier-prices:" + String(id);
function policy(input, c, actor, now = Date.now()) {
  const { mode, scope } = input;
  if (!["auto", "compare", "feed", "exempt"].includes(mode))
    throw Error("Choose an MRP source.");
  const base = { mode, id: crypto.randomUUID(), actor, confirmedAt: now };
  if (mode === "auto") return base;
  if (
    !["products", "variants", "all"].includes(scope) ||
    (mode === "exempt" && scope !== "products")
  )
    throw Error("Choose the products covered by the documentation.");
  if (mode === "compare" && !["shopify", "shopify-admin"].includes(c.platform))
    throw Error("Only Shopify compare-at mapping is supported.");
  const ids = scope === "all" ? [] : input.ids;
  if (
    !Array.isArray(ids) ||
    ids.length > 20000 ||
    (scope !== "all" && !ids.length) ||
    ids.some((x) => typeof x !== "string" || !x || x.length > 250)
  )
    throw Error("Choose the applicable items.");
  const evidence = String(input.evidence || "").trim();
  const until = Date.parse(input.until);
  if (
    input.confirm !== true ||
    evidence.length < 8 ||
    evidence.length > 500 ||
    !Number.isFinite(until) ||
    until <= now
  )
    throw Error(
      "Record the source of approval, confirm scope and select a future expiry.",
    );
  Object.assign(base, { scope, ids: [...new Set(ids)], until, evidence });
  if (mode === "feed") {
    const url = new URL(secureUrl(input.url));
    if (url.hostname === "docs.google.com") {
      const match = /^\/spreadsheets\/d\/([a-zA-Z0-9_-]{12,})\//.exec(
        url.pathname,
      );
      if (!match || input.authorization)
        throw Error(
          "Use the original Google Sheet link and share read access with the service account.",
        );
      base.sheet = match[1];
      base.tab = String(input.tab || "")
        .trim()
        .slice(0, 80);
    } else {
      if (
        (input.authorization || "").length > 4000 ||
        /[\r\n]/.test(input.authorization || "")
      )
        throw Error("Invalid authorization header.");
      base.location = encrypt(
        JSON.stringify({
          url: url.href,
          authorization: input.authorization || "",
        }),
        purpose(c._id),
      );
    }
    base.host = url.hostname;
  }
  return base;
}
function summary(p) {
  if (!p) return { mode: "auto" };
  const { mode, scope, ids, until, confirmedAt, host, evidence } = p;
  return {
    mode,
    scope,
    ids,
    until,
    confirmedAt,
    host,
    evidence,
    expired: mode !== "auto" && !current(p),
  };
}
function matrix(rows) {
  const [header, ...values] = rows;
  if (
    !Array.isArray(header) ||
    header.length > 80 ||
    new Set(header.map(key)).size !== header.length
  )
    throw Error("Check price list headings.");
  return values.map((row) => {
    if (!Array.isArray(row) || row.length > header.length)
      throw Error("Check price list columns.");
    return Object.fromEntries(header.map((h, i) => [h, row[i]]));
  });
}
// Supplier exports can put several offers underneath a product. Never turn an
// unidentified child row into a price that applies to all of its siblings.
function variants(product) {
  if (!Array.isArray(product.variants)) return [product];
  const parent = product.productId ?? product.product_id ?? product.id;
  return product.variants.map((v) => {
    const variant = v.variantId ?? v.variant_id ?? v.id;
    const productId = v.productId ?? v.product_id ?? parent;
    if (
      ![variant, v.sku, v.gtin, v.ean, v.barcode, v.variantUrl, v.variant_url]
        .some((id) => text(id)) ||
      (parent != null && String(productId) !== String(parent))
    )
      throw Error("Include a matching product and variant identity.");
    const out = { ...v };
    if (product.currency && product.currency !== "INR")
      out.currency = product.currency;
    if (v.variantId == null && v.variant_id == null && variant != null)
      out.variantId = variant;
    if (v.productId == null && v.product_id == null && productId != null)
      out.productId = productId;
    return out;
  });
}
function xmlRecord(node) {
  const row = Object.create(null);
  const children = [];
  for (const c of node.children) {
    if (c.name === "variants")
      children.push(...c.children.filter((v) => v.name === "variant"));
    else if (c.name === "variant") children.push(c);
    else {
      if (Object.hasOwn(row, c.name))
        throw Error("Duplicate price list field.");
      row[c.name] = c.text.trim();
    }
  }
  if (children.length) row.variants = children.map(xmlRecord);
  return row;
}
function decode(buffer, type) {
  const text = buffer.toString("utf8");
  if (type.includes("csv")) {
    const result = require("papaparse").parse(text, {
      delimiter: ",",
      skipEmptyLines: "greedy",
    });
    if (result.errors.length) throw Error("Check supplier CSV.");
    return matrix(result.data);
  }
  if (type.includes("json")) {
    const data = JSON.parse(text);
    const rows = data.prices || data.products || data;
    const total = data.total ?? data.total_count ?? data.pagination?.total;
    if (
      data.next ||
      data.hasMore ||
      data.next_cursor ||
      data.nextCursor ||
      data.links?.next ||
      data.pageInfo?.hasNextPage ||
      data.pagination?.next ||
      data.pagination?.hasMore ||
      (Array.isArray(rows) && total != null && Number(total) !== rows.length)
    )
      throw Error("Connect a complete price list export.");
    if (Array.isArray(data.values)) return matrix(data.values);
    return Array.isArray(rows) ? rows.flatMap(variants) : rows;
  }
  const root = require("./adapters").xmlTree(text);
  const parent =
    root.name === "rss"
      ? root.children.find((c) => c.name === "channel")
      : root;
  if (
    parent.children.some(
      (r) =>
        (r.name === "next" && r.text.trim()) ||
        (r.name === "link" && r.attributes.rel === "next"),
    )
  )
    throw Error("Connect a complete price list export.");
  return parent.children
    .filter((r) =>
      ["product", "item", "row", "variant", "entry"].includes(r.name),
    )
    .flatMap((r) => variants(xmlRecord(r)));
}
const text = (v) => String(v ?? "").trim();
const fields = ["variant", "sku", "barcode", "product", "url"];
// An approved brand feed can expressly attest a single amount for the
// whole product. Do not recognize this header in generic product metadata
// or turn a supplier's variant row into a broader product declaration.
const collective = key("MRP for all variants (INR)");
const productColumns = new Set(["productid", "url", "currency", collective]);
function normalize(record, origin, isolatePriceErrors = false, platform) {
  const row = Object.create(null);
  for (const [k, v] of Object.entries(record)) {
    if (Object.hasOwn(row, key(k))) throw Error("Duplicate price list column.");
    row[key(k)] = v;
  }
  const shared = Object.hasOwn(row, collective);
  const values = Object.keys(row)
    .filter((k) => k === collective || k === "verifiedmrp" || isMrpField(k))
    .map((k) => row[k])
    .filter((v) => text(v));
  if (!values.length) return null;
  for (const id of [
    row.productid,
    row.productkey,
    row.variantid,
    row.sku,
    row.variantsku,
    row.barcode,
    row.gtin,
    row.ean,
  ]) {
    if (id != null && typeof id !== "string" && !Number.isSafeInteger(id))
      throw Error("Use plain text for supplier identifiers.");
  }
  function single(values, convert) {
    const distinct = new Set(values.map(text).filter(Boolean).map(convert));
    if (distinct.size > 1) throw Error("Conflicting supplier identifiers.");
    return [...distinct][0] || "";
  }
  const shopify = ["shopify", "shopify-admin"].includes(platform);
  const variantIds = [text(row.variantid).replace(/^v_/, "")];
  const productUrls = [];
  let invalidLink = false;
  for (const column of ["url", "producturl", "varianturl"]) {
    const input = row[column];
    if (!text(input)) continue;
    const href = canonicalUrl(text(input), origin);
    const scoped = shopify && shopifyVariantLink(href);
    if (scoped) {
      variantIds.push(scoped.variant);
      productUrls.push(scoped.product);
    } else {
      // A variant URL without an exact option must never become a
      // product-wide MRP. Isolate unsupported links in the supplier book.
      if (column === "varianturl" ||
          (shopify && new URL(href).searchParams.has("variant")))
        invalidLink = true;
      productUrls.push(href);
    }
  }
  const info = {
    product: single([row.productid, row.productkey], (s) =>
      shopifyId(s.replace(/^p_/, ""), "Product", platform),
    ),
    variant: single(variantIds, (s) => shopifyId(s, "ProductVariant", platform)),
    sku: single([row.sku, row.variantsku], (s) => s.toUpperCase()),
    barcode: single([row.barcode, row.gtin, row.ean], (s) => s),
    url: single(productUrls, (s) => s),
  };
  const primary = fields.find((f) => info[f]);
  if (!primary || fields.some((f) => info[f].length > 2048))
    throw Error("Use stable supplier identifiers.");
  try {
    if (invalidLink) throw Error("Check supplier variant URL and market.");
    if (shared && (
      primary !== "product" || !text(row.productid) || !info.url || !text(row[collective]) ||
      row.currency !== "INR" || Object.keys(row).some(k => !productColumns.has(k)) ||
      !["number", "string"].includes(typeof row[collective]) ||
      (shopify && !/^[1-9][0-9]*$/.test(info.product))
    )) throw Error("Use the complete product-wide INR template without option restrictions.");
    if (
      ["product", "url"].includes(primary) &&
      [
        row.option,
        row.size,
        row.color,
        row.colour,
        row.flavour,
        row.weight,
        row.volume,
        row.packsize,
      ].some((v) => text(v))
    )
      throw Error("Include a variant ID, SKU or barcode for each option.");
    const prices = values.map(amount);
    if (new Set(prices).size > 1)
      throw Error("Conflicting supplier MRPs for one row.");
    if (
      [row.currency, row.currencycode, row.pricecurrency].some(
        (c) => c && c !== "INR",
      )
    )
      throw Error("Check price list currency.");
    return { ...info, primary, mrp: prices[0] };
  } catch (error) {
    if (!isolatePriceErrors) throw error;
    // Keep the identifier in the index. Dropping the row would let a
    // conflicting product-wide value override this variant's failed check.
    return { ...info, primary, invalid: true };
  }
}
function index(rows, ambiguous = [], platform) {
  const data = new Map(),
    blocked = new Set(
      ambiguous.map((id) =>
        id.startsWith("variant:")
          ? "variant:" + shopifyId(id.slice(8), "ProductVariant", platform)
          : id,
      ),
    );
  for (const original of rows) {
    const row =
      platform === "shopify" || platform === "shopify-admin"
        ? {
            ...original,
            product: shopifyId(original.product, "Product", platform),
            variant: shopifyId(original.variant, "ProductVariant", platform),
          }
        : original;
    const id = row.primary + ":" + row[row.primary];
    data.set(id, data.has(id) || blocked.has(id) ? null : row);
  }
  return data;
}
function match(book, raw, v, origin, platform) {
  const ids = {
    product: shopifyId(text(raw.id), "Product", platform),
    variant: v === raw ? "" : shopifyId(text(v.id), "ProductVariant", platform),
    sku: text(v.sku).toUpperCase(),
    barcode: text(v.barcode ?? v.gtin ?? v.ean),
    url: raw.url ? canonicalUrl(raw.url, origin) : "",
  };
  const matches = [];
  for (const f of fields) {
    if (!ids[f]) continue;
    const id = f + ":" + ids[f];
    if (!book.has(id)) continue;
    const row = book.get(id);
    if (row?.invalid)
      throw Error(
        "Check this supplier row for an invalid MRP, currency or missing variant identifier.",
      );
    if (!row || fields.some((k) => row[k] && row[k] !== ids[k]))
      throw Error("Conflicting or ambiguous supplier MRP identifiers.");
    matches.push(row.mrp);
  }
  if (new Set(matches).size > 1)
    throw Error("Conflicting supplier MRPs for this variant.");
  return matches[0];
}
async function fetchList(
  c,
  p,
  reader = require("../productSource").readPublic,
) {
  let data;
  if (p.sheet) {
    const { GoogleAuth } = require("google-auth-library");
    const email = process.env.PARTNER_SHEETS_CLIENT_EMAIL,
      privateKey = process.env.PARTNER_SHEETS_PRIVATE_KEY;
    if (!email || !privateKey)
      throw Error("Configure the read-only Sheets service account.");
    const auth = new GoogleAuth({
      credentials: {
        client_email: email,
        private_key: privateKey.replace(/\\n/g, "\n"),
      },
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });
    const range =
      (p.tab ? "'" + p.tab.replace(/'/g, "''") + "'!" : "") + "A:AZ";
    const origin = "https://sheets.googleapis.com";
    data = await reader(
      origin +
        "/v4/spreadsheets/" +
        p.sheet +
        "/values/" +
        encodeURIComponent(range),
      false,
      {
        types: ["application/json"],
        origin,
        maxBytes: 5000000,
        authorization: "Bearer " + (await auth.getAccessToken()),
        beforeRedirect: () => {
          throw Error("Unexpected Sheets redirect.");
        },
      },
    );
  } else {
    const { url, authorization } = JSON.parse(
      decrypt(p.location, purpose(c._id)),
    );
    data = await reader(secureUrl(url), false, {
      types: TYPES,
      origin: new URL(url).origin,
      authorization,
      maxBytes: 5000000,
      beforeRedirect: () => {
        throw Error("Use a direct supplier URL.");
      },
    });
  }
  if (data.link && /\brel\s*=\s*["']?next\b/i.test(data.link))
    throw Error("Connect a complete price list export.");
  const records = decode(data.buffer, data.type);
  if (!Array.isArray(records) || !records.length || records.length > 50000)
    throw Error("Supply a complete price list of up to 50,000 rows.");
  const rows = records
    .map((r) => normalize(r, c.origin, true, c.platform))
    .filter(Boolean);
  if (
    !rows.some((r) => !r.invalid) ||
    Buffer.byteLength(JSON.stringify(rows)) > 10000000
  )
    throw Error("Supply a valid MRP list.");
  return rows;
}
// SKU, barcode or variant references must be unique in the connected catalogue.
// Newly introduced identifiers can be resolved on the next scan.
async function ambiguous(c, rows) {
  const seen = new Map(
    rows
      .filter((r) => ["variant", "sku", "barcode"].includes(r.primary))
      .map((r) => [r.primary + ":" + r[r.primary], 0]),
  );
  if (!seen.size) return [];
  for await (const item of Listing.find({ connection: c._id })
    .select("source.variants source.sku source.barcode source.gtin source.ean")
    .lean()
    .cursor()) {
    for (const v of item.source?.variants || [item.source || {}]) {
      for (const id of [
        "sku:" + text(v.sku).toUpperCase(),
        "variant:" + shopifyId(text(v.id), "ProductVariant", c.platform),
        "barcode:" + text(v.barcode ?? v.gtin ?? v.ean),
      ]) {
        if (seen.has(id)) seen.set(id, seen.get(id) + 1);
      }
    }
  }
  return [...seen].filter(([, n]) => n !== 1).map(([k]) => k);
}
const cache = new Map();
async function attach(c, { job, session, failClosed = false } = {}) {
  // A reused connection must not keep the previous book when the approval
  // expires or the current refresh cannot verify its timestamp.
  delete c.mrpBook;
  delete c.mrpCheckedAt;
  const p = c.mrpPolicy;
  if (p?.mode !== "feed" || !current(p)) return;
  const query = { connection: c._id, policy: p.id };
  let entry = await MrpBook.findOne(query)
    .select("-rows")
    .session(session || null)
    .lean();
  if (job && String(entry?.job) !== String(job._id)) {
    let rows;
    try {
      rows = await fetchList(c, p);
    } catch (e) {
      throw Object.assign(
        Error(
          "Supplier MRP source unavailable or invalid. Check read access, file format and INR prices.",
        ),
        { code: "MRP_SOURCE", retryAfterMs: e.retryAfterMs },
      );
    }
    const blocked = await ambiguous(c, rows);
    const now = new Date();
    entry = await MrpBook.findOneAndUpdate(
      query,
      {
        $set: {
          rows,
          blocked,
          checkedAt: now,
          job: job._id,
          expires: new Date(+now + 7 * 86400000),
        },
      },
      { upsert: true, returnDocument: "after" },
    ).lean();
  }
  // TTL cleanup is asynchronous. Do not trust a stale, future-dated or
  // malformed observation simply because the document still exists.
  const now = Date.now();
  const checked = Number(entry?.checkedAt);
  if (!Number.isFinite(checked) || checked <= 0 || checked > now ||
      (entry.expires != null && !(Number(entry.expires) > now)) ||
      now - checked >= Math.max((c.interval || 1440) * 2, 15) * 60000) {
    if (failClosed) throw Error("Supplier MRP verification is stale.");
    return;
  }
  const id = String(entry._id) + ":" + entry.job;
  if (!cache.has(id)) {
    const book = entry.rows
      ? entry
      : await MrpBook.findOne({ ...query, job: entry.job })
          .session(session || null)
          .lean();
    if (!book) throw Error("Supplier list changed. Refresh verification.");
    if (cache.size >= 4) cache.delete(cache.keys().next().value);
    cache.set(id, index(book.rows, book.blocked, c.platform));
  }
  c.mrpBook = cache.get(id);
  c.mrpCheckedAt = entry.checkedAt;
}
module.exports = {
  policy,
  summary,
  decode,
  normalize,
  index,
  match,
  attach,
  fetchList,
};
