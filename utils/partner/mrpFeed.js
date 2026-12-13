"use strict";
const crypto = require("node:crypto");
const { key, amount, current } = require("./mrp");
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
    if (data.next || data.hasMore)
      throw Error("Connect a complete price list export.");
    if (Array.isArray(data.values)) return matrix(data.values);
    return data.prices || data.products || data;
  }
  const root = require("./adapters").xmlTree(text);
  const parent =
    root.name === "rss"
      ? root.children.find((c) => c.name === "channel")
      : root;
  return parent.children
    .filter((r) =>
      ["product", "item", "row", "variant", "entry"].includes(r.name),
    )
    .map((r) =>
      Object.fromEntries(r.children.map((c) => [c.name, c.text.trim()])),
    );
}
const text = (v) => String(v ?? "").trim();
const fields = ["variant", "sku", "barcode", "product", "url"];
function normalize(record, origin) {
  const row = Object.create(null);
  for (const [k, v] of Object.entries(record)) {
    if (row[key(k)] != null) throw Error("Duplicate price list column.");
    row[key(k)] = v;
  }
  const value =
    row.mrp ??
    row.mrpinr ??
    row.manufacturermrp ??
    row.maximumretailprice ??
    row.verifiedmrp;
  if (!text(value)) return null;
  if (row.currency && row.currency !== "INR")
    throw Error("Check price list currency.");
  const info = {
    product: text(row.productid ?? row.productkey).replace(/^p_/, ""),
    variant: text(row.variantid).replace(/^v_/, ""),
    sku: text(row.sku ?? row.variantsku).toUpperCase(),
    barcode: text(row.barcode ?? row.gtin ?? row.ean),
    url:
      row.url || row.producturl
        ? canonicalUrl(row.url || row.producturl, origin)
        : "",
    mrp: amount(value),
  };
  const primary = fields.find((f) => info[f]);
  if (!primary || fields.some((f) => info[f].length > 2048))
    throw Error("Use stable supplier identifiers.");
  return { ...info, primary };
}
function index(rows, ambiguous = []) {
  const data = new Map(),
    blocked = new Set(ambiguous);
  for (const row of rows) {
    const id = row.primary + ":" + row[row.primary];
    data.set(id, data.has(id) || blocked.has(id) ? null : row);
  }
  return data;
}
function match(book, raw, v, origin) {
  const ids = {
    product: text(raw.id),
    variant: v === raw ? "" : text(v.id),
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
  const records = decode(data.buffer, data.type);
  if (!Array.isArray(records) || !records.length || records.length > 50000)
    throw Error("Supply a complete price list of up to 50,000 rows.");
  const rows = records.map((r) => normalize(r, c.origin)).filter(Boolean);
  if (!rows.length || Buffer.byteLength(JSON.stringify(rows)) > 10000000)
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
        "variant:" + text(v.id),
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
        { retryAfterMs: e.retryAfterMs },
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
  if (
    !entry ||
    Date.now() - entry.checkedAt >
      Math.max((c.interval || 1440) * 2, 15) * 60000
  ) {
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
    cache.set(id, index(book.rows, book.blocked));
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
