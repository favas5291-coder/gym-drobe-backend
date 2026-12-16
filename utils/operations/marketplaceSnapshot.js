"use strict";

const mongoose = require("mongoose");
const { Connection, Job, Listing, Failure, Operator } = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const Supplier = require("../../models/Supplier");
const { plain } = require("../partner/product");
const { batchEnd, indexRows } = require("../partner/batch");
const { manualMatches } = require("../partner/identity");
const { saleOptions } = require("../partner/salesReadiness");
const { orderable } = require("../partner/variantLedger");
const { snapshot } = require("../partner/scanProgress");
const { dateKey } = require("./ledger");

const maxTimeMS = 5000;
const id = String;
const fields = keys => Object.fromEntries(keys.split(" ").map(k => [k, 1]));
const sourceFields = fields("brand name supplier origin interval createdAt paused syncStock syncPrice lastStockSync lastPriceSync nextRun failures awaitingPublication importNew");
const jobFields = fields("active status mode leaseUntil due updatedAt observedAt scanStartedAt scanFinishedAt activatedProducts activatedVariants offset expected page discovered inspectedProducts inspectedVariants failed inspectionErrors discoverySkipped notModified outOfScope attempts remaining activeOnly existingOnly createdAt issue stage methodA methodB duplicates recovered imported updated skipped review");
const listingFields = fields("connection externalId product publicationState publicationHold problem mrpMissing discontinued overrides.unpublish lastVerified inventory.state mediaHealth.broken source.name identityKeys lastSeen importMethod prepared.raw.name prepared.job");
const asText = (s, fallback) => typeof s === "string" && plain(s, 140) || fallback;

// The active job and last finished job may contain megabytes of discovery
// data. Only work still staged for a live import can be an incoming product.
async function sources(session) {
  return Connection.aggregate([
    { $project: { ...sourceFields, lastError: { $gt: ["$lastError", ""] },
      feed: { $eq: ["$mrpPolicy.mode", "feed"] } } },
    { $lookup: { from: Job.collection.name, localField: "_id", foreignField: "connection",
      let: { syncNew: "$importNew", paused: "$paused" },
      pipeline: [
        { $sort: { _id: -1 } }, { $limit: 1 },
        { $project: { ...jobFields, scanError: { $gt: ["$scanError", ""] },
          rows: { $cond: [
            { $and: ["$active", { $not: ["$$paused"] }, { $not: ["$staged.rechecking"] },
              { $not: ["$existingOnly"] }, { $not: ["$activeOnly"] },
              { $or: [{ $eq: ["$mode", "import"] }, { $and: ["$$syncNew", { $eq: ["$mode", "sync"] }] }] }] },
            "$staged.rows", "$$REMOVE",
          ] },
          pageMethod: { $or: [{ $eq: ["$staged.method", "page"] },
            { $eq: ["$staged.discoveryMethod", "sitemap"] }, { $eq: ["$staged.rechecking", true] }] },
          current: { $cond: ["$active", { $let: {
            vars: { row: { $arrayElemAt: ["$staged.rows", { $ifNull: ["$offset", 0] }] } },
            in: "$$row.name",
          } }, "$$REMOVE"] },
        } },
      ], as: "recent" } },
    { $set: { job: { $first: "$recent" } } },
    { $unset: "recent" },
    { $lookup: { from: Supplier.collection.name, localField: "supplier", foreignField: "_id",
      pipeline: [{ $match: { status: "active", "verification.status": "verified",
        "fulfillment.dispatchToCustomer": true } }, { $project: { _id: 1 } }], as: "ready" } },
  ]).session(session).option({ maxTimeMS });
}

// Use the worker's identity rules. A repeated supplier item, approval,
// existing editor listing or scheduled recheck is never a new addition.
async function incoming(source, job, known, session, now) {
  const rows = job?.rows;
  if (!job?.active || !Array.isArray(rows) || !rows.length || source.paused || job.status === "paused" ||
      job.existingOnly || job.activeOnly || !(job.mode === "import" ||
        job.mode === "sync" && source.importNew)) return [];
  const offset = job.offset || 0;
  const leased = job.status === "running" && job.leaseUntil > now;
  const end = leased ? batchEnd(rows, offset, Math.min(rows.length, offset + 100)) : offset;
  const seen = new Set(), candidates = [];
  for (let i = offset; i < rows.length; i++) {
    const raw = rows[i];
    let entry;
    try { [entry] = indexRows([raw], source.origin); } catch { continue; }
    if (known.has(entry.id) || raw.discontinued || raw.publicationRestricted) continue;
    const keys = ["id:" + entry.id, ...entry.identityKeys];
    if (entry.canonical) keys.push("url:" + entry.canonical);
    if (keys.some(key => seen.has(key))) continue;
    for (const key of keys) seen.add(key);
    candidates.push({ ...entry, keys, i });
  }
  const result = [];
  // Bound both the number of URL ranges and the number of SKU keys per query.
  for (let offset = 0; offset < candidates.length; offset += 25) {
    const group = candidates.slice(offset, offset + 25);
    const urls = group.map(x => x.canonical).filter(Boolean);
    const skus = group.flatMap(x => x.identityKeys);
    const exclude = new Set();
    if (urls.length || skus.length) {
      const matches = await Listing.find({ $or: [
        ...(urls.length ? [{ connection: source._id, canonical: { $type: "string", $in: urls } }] : []),
        ...(skus.length ? [{ connection: source._id, "identityKeys.0": { $exists: true }, identityKeys: { $in: skus } }] : []),
      ] }).select("canonical identityKeys").session(session).maxTimeMS(maxTimeMS).lean();
      for (const m of matches) {
        if (m.canonical) exclude.add("url:" + m.canonical);
        for (const key of m.identityKeys || []) exclude.add(key);
      }
      if (urls.length)
        for (const [url, matches] of await manualMatches(Product, urls, session))
          if (matches.length) exclude.add("url:" + url);
    }
    for (const { i, keys, identityKeys } of group) {
      if (keys.some(k => exclude.has(k))) continue;
      result.push({ id: id(job._id) + "-" + i, identityKeys, method: job.pageMethod ? "page" : "bulk", name: asText(rows[i].name, "Incoming product"),
        state: i < end ? "adding" : "queued", at: job.observedAt || null });
    }
  }
  return result;
}

// Store only minimal selection facts, never full product/source documents.
function item(p) {
  const order = orderable(p);
  return {
    _id: id(p._id), listing: id(p.partnerListing), supplier: id(p.supplier),
    name: asText(p.name, ""), createdAt: p.createdAt, archived: !!p.partnerArchived,
    active: p.isActive === true && !p.catalogueOnly,
    preview: p.isActive === false && p.catalogueOnly === true,
    expires: p.previewStatus?.expires, sold: p.stockStatus === "out-of-stock",
    noDelivery: p.delivery?.available === false,
    order, variants: order ? saleOptions(p) : 0,
  };
}

async function read(now, previous, session) {
  // A common snapshot prevents counting a committed addition on its old
  // staged page too. Refresh deletions and writes without timestamps by
  // rebuilding every minute. Overlap reads to catch long worker commits.
  const refresh = previous && +now - previous.base < 60000;
  const changed = refresh ? { updatedAt: { $gte: new Date(previous.base - 60000) } } : {};
  const listings = new Map(refresh ? previous.listings : []);
  const products = new Map(refresh ? previous.products : []);
  const sourcesSeen = await sources(session);
  const rows = Listing.aggregate([
    { $match: changed },
    { $project: { ...listingFields, verificationError: { $gt: ["$verificationError", ""] },
      hasInventory: { $gt: ["$source.inventoryUrl", ""] } } },
  ]).session(session).option({ maxTimeMS }).cursor({ batchSize: 1000 });
  for await (const r of rows) listings.set(id(r._id), r);
  const items = Product.aggregate([
    { $match: refresh ? changed : { partnerListing: { $type: "objectId" } } },
    { $project: {
      ...fields("partnerListing supplier partnerArchived isActive catalogueOnly name stock stockStatus price createdAt previewStatus.expires delivery.available"),
      variants: { $cond: ["$isActive", "$variants", "$$REMOVE"] },
      availabilityOptions: { $cond: ["$isActive", "$availabilityOptions", "$$REMOVE"] },
      variantPrices: { $cond: ["$isActive", "$variantPrices", "$$REMOVE"] },
    } },
  ]).session(session).option({ maxTimeMS }).cursor({ batchSize: 1000 });
  for await (const p of items) {
    if (p.partnerListing) products.set(id(p._id), item(p));
    else products.delete(id(p._id));
  }
  const ids = new Map(sourcesSeen.map(c => [id(c._id), new Set()]));
  for (const r of listings.values()) ids.get(id(r.connection))?.add(r.externalId);
  const brands = [];
  for (const c of sourcesSeen) {
    const { job } = c;
    const scan = snapshot(c, job, now);
    const candidates = await incoming(c, job, ids.get(id(c._id)), session, now);
    const adding = candidates.filter(x => x.state === "adding").length;
    const name = [c.brand, c.name].find(s => typeof s === "string" &&
      /^[\p{L}\p{M}0-9_.&' ()+-]{1,100}$/u.test(s)) || "Brand " + id(c._id).slice(-6);
    const status = {
      id: scan.id, brand: id(c._id), name, state: scan.state,
      active: scan.active && !["interrupted", "paused"].includes(scan.state),
      mode: scan.mode, inspected: scan.inspectedProducts, expected: scan.expectedProducts,
      activatedProducts: scan.activatedProducts, activatedVariants: scan.activatedVariants,
      errors: scan.errors, adding, queued: candidates.length - adding,
      current: scan.state === "running" && job.status === "running" ? asText(job.current, null) : null,
      speed: scan.productsPerMinute, startedAt: scan.startedAt, finishedAt: scan.finishedAt,
      lastSuccess: scan.lastSuccess, nextRun: scan.nextRun,
      lastPrice: c.lastPriceSync || null,
      stage: job?.stage || null,
      queuedAt: scan.active && !c.paused && (job.status === "queued" || job.status === "partial")
        ? job.due || job.createdAt || null : null,
      ...Object.fromEntries(["methodA", "methodB", "duplicates", "recovered", "imported", "updated", "skipped", "review"]
        .map(key => [key, Number.isSafeInteger(job?.[key]) ? job[key] : null])),
    };
    if (job) delete job.rows;
    brands.push({ id: id(c._id), name, source: c, status, candidates });
  }
  const operators = await Operator.find({ _id: { $in: ["inventory", "pricing"] } })
    .session(session).maxTimeMS(maxTimeMS).lean();
  const failures = await Failure.find({ open: true }).select("connection identity updatedAt job")
    .session(session).maxTimeMS(maxTimeMS).lean();
  return { base: refresh ? previous.base : +now, asOf: now,
    listings, products, brands, operators, failures };
}

// Share a read between tabs. User filters never create permanent cache keys.
let cached, pending;
async function load(now) {
  const db = mongoose.connection.db;
  if (cached?.db === db && cached?.asOf <= now && now - cached.asOf < 2000 &&
      dateKey(now) === dateKey(cached.asOf)) return cached;
  if (pending) {
    const result = await pending;
    return result.db === db && dateKey(now) === dateKey(result.asOf) ? result : load(now);
  }
  const prior = cached?.db === db && cached?.asOf <= now ? cached : null;
  pending = (async () => {
    const session = await mongoose.startSession({ snapshot: true });
    try {
      const result = await read(now, prior, session);
      cached = { ...result, db };
      return cached;
    } finally {
      await session.endSession();
    }
  })().finally(() => { pending = null; });
  return pending;
}

module.exports = { load, incoming, item };
