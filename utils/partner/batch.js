"use strict";
const { Listing, Failure, Audit } = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const Supplier = require("../../models/Supplier");
const { plain } = require("./product");
const { canonicalUrl, manualMatches } = require("./identity");

// Keep transactions short even for unusually large item payloads.
function batchEnd(rows, start, end) {
  let n = start,
    bytes = 0;
  // Compact supplier rows can share a larger commit. Keep the smaller
  // transaction for rich catalogues, missing identities and large option sets.
  for (; n < end && n - start < 50; n++) {
    const row = rows[n];
    bytes += Buffer.byteLength(JSON.stringify(row ?? null));
    if (bytes > 96 * 1024 || !row?.url || row.variants?.length > 4)
      end = Math.min(end, start + 25);
    if (n >= end) break;
    if (bytes > 512 * 1024 && n > start) break;
  }
  return n;
}

function identity(raw, origin) {
  const canonical = raw.url ? canonicalUrl(raw.url, origin) : undefined;
  const key = raw.id ?? canonical ?? raw.sku;
  if (typeof key !== "string" && !Number.isSafeInteger(key))
    throw Error("Missing stable source identity.");
  const id = String(key).trim();
  if (!id || id.length > 2048) throw Error("Missing stable source identity.");
  const identityKeys = [
    ...new Set(
      [
        raw.sku,
        ...(Array.isArray(raw.variants) ? raw.variants.map((v) => v?.sku) : []),
      ]
        .filter(Boolean)
        .map((v) => "sku:" + plain(v, 100).toUpperCase()),
    ),
  ];
  return { id, canonical, identityKeys };
}

// Identity changes can overlap within a batch. In that case the caller splits
// the transaction, preserving the exact result of processing in source order.
function indexRows(rows, origin) {
  const keys = new Set();
  return rows.map((raw) => {
    const info = identity(raw, origin);
    for (const key of [
      "id:" + info.id,
      ...(info.canonical ? ["url:" + info.canonical] : []),
      ...info.identityKeys,
    ]) {
      if (keys.has(key))
        throw Error("Process overlapping identities in order.");
      keys.add(key);
    }
    return info;
  });
}

// Each incoming identity belongs to one row (checked by indexRows).
// Walk the persisted keys once, including variant SKUs, and reject ambiguous
// matches in either direction so the worker can retry those rows in order.
function matchListings(entries, listings) {
  const wanted = new Map();
  for (const entry of entries) {
    wanted.set("id:" + entry.id, entry);
    if (entry.canonical) wanted.set("url:" + entry.canonical, entry);
    for (const key of entry.identityKeys) wanted.set(key, entry);
  }
  for (const listing of listings) {
    let matched;
    for (const key of [
      "id:" + listing.externalId,
      ...(listing.canonical ? ["url:" + listing.canonical] : []),
      ...(listing.identityKeys || []),
    ]) {
      const entry = wanted.get(key);
      if (!entry) continue;
      if (matched && matched !== entry)
        throw Error("Process overlapping identities in order.");
      if (entry.listing && entry.listing !== listing)
        throw Error("Conflicting source identity and canonical URL.");
      entry.listing = listing;
      matched = entry;
    }
  }
}

async function loadBatch(rows, source, mode, session) {
  const entries = indexRows(rows, source.origin);
  const urls = entries.map((v) => v.canonical).filter(Boolean);
  const skus = entries.flatMap((v) => v.identityKeys);
  if (source.platform === "shopify") {
    for (const row of rows) for (const v of row.variants || [])
      if (Number.isSafeInteger(v?.id)) skus.push("shopify-variant:" + v.id);
  }
  let listings = await Listing.find({
    // Keep the compound indexes usable for each branch. A leading
    // connection filter alone can turn this into a scan of every listing.
    $or: [
      { externalId: { $in: entries.map((v) => v.id) } },
      ...(urls.length ? [{ canonical: { $in: urls, $type: "string" } }] : []),
      ...(skus.length
        ? [{ identityKeys: { $in: skus }, "identityKeys.0": { $exists: true } }]
        : []),
    ].map((key) => ({ connection: source._id, ...key })),
  })
    .limit(entries.length + 2)
    .session(session);
  listings = require("./shopifySiblings").separate(rows, entries, source, listings);
  if (listings.length > entries.length)
    throw Error("Conflicting source identity and canonical URL.");
  matchListings(entries, listings);
  const linked = listings.map((v) => v.product).filter(Boolean);
  const products = new Map();
  const pending = [],
    changed = [],
    events = [],
    successful = [];
  let supplier = null,
    manual = new Map();
  if (mode !== "prepare") {
    if (linked.length) {
      for (const product of await Product.find({ _id: { $in: linked } })
        .select(
          "+supplier +partnerListing +partnerArchived +meeshoProductLink +marketplaceAccount +marketplaceListing +marketplaceCommercial +fulfillment",
        )
        .session(session))
        products.set(product.id, product);
    }
    const fresh = entries.filter(
      (entry) =>
        mode !== "activate" &&
        !entry.listing?.product &&
        entry.canonical &&
        (entry.listing ||
          !(mode === "publish" || (mode === "sync" && !source.importNew))),
    );
    if (fresh.length)
      manual = await manualMatches(
        Product,
        fresh.map((v) => v.canonical),
        session,
      );
    supplier = await Supplier.findById(source.supplier)
      .select("+verification +fulfillment +marketplaceAccount")
      .session(session)
      .lean();
  }
  return {
    entries,
    products,
    supplier,
    manual,
    pending,
    changed,
    events,
    successful,
    async flush() {
      // Validation for Product runs before calculating inventory, history and
      // protected fields. bulkSave retains pre-save hooks and version checks.
      if (changed.length)
        await Product.bulkSave(changed, { session, validateBeforeSave: false });
      if (pending.length) await Listing.bulkSave(pending, { session });
      const written = events.length ? await Audit.insertMany(events, { session }) : [];
      if (successful.length)
        await Failure.updateMany(
          { connection: source._id, identity: { $in: successful }, open: true },
          { $set: { open: false } },
          { session },
        );
      return written;
    },
  };
}
module.exports = { batchEnd, indexRows, matchListings, loadBatch };
