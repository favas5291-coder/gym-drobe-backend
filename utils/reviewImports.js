"use strict";
const mongoose = require("mongoose");
const { createHash } = require("node:crypto");
const { Listing, Connection } = require("../models/PartnerImport");
const { readPublic } = require("./productSource");
const { secureUrl } = require("./partner/access");

// One signed-off full export per connection. Snapshot replacement is atomic.
// Product groups are keyed by hash, never by a path from the remote JSON.
const hash = value => createHash("sha256").update(value).digest("hex");
const schema = new mongoose.Schema({
  _id: String, lease: Date, next: Date, freshUntil: Date,
  checked: Date, lastFailure: Date, data: mongoose.Schema.Types.Mixed,
});
schema.index({ freshUntil: 1 }, { expireAfterSeconds: 0 });
const Snapshot = mongoose.model("ReviewExport", schema);
const HOUR = 3600000;
const id = value => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
const clean = (value, n) => typeof value === "string" && value.length <= n &&
  !/[<>@\u0000-\u0008\u202a-\u202e]|https?:|(?:\d[ ().+-]*){9}/i.test(value) ? value.trim() : "";
function settings(env = process.env.GYMDROBE_REVIEW_FEEDS) {
  if (!env) return [];
  let feeds;
  try { feeds = JSON.parse(env); } catch { return []; }
  if (!Array.isArray(feeds)) return [];
  return feeds.flatMap(rule => {
    try {
      if (!id(rule.connection) || !id(rule.supplier) || !clean(rule.source, 80) ||
          !["reviews", "aggregate", "link"].includes(rule.rights) ||
          !(Date.parse(rule.until) > Date.now()) || !rule.evidence?.trim() ||
          new URL(secureUrl(rule.origin)).origin !== rule.origin ||
          feeds.filter(r => r?.connection === rule.connection).length !== 1) return [];
      if (rule.rights !== "link") secureUrl(rule.feed);
      if (rule.mediaOrigin && new URL(secureUrl(rule.mediaOrigin)).origin !== rule.mediaOrigin) return [];
      return [{ ...rule, key: hash(JSON.stringify(rule)) }];
    } catch { return []; }
  });
}
function media(entry, rule) {
  if (rule.allowMedia !== true || !rule.mediaOrigin || !Array.isArray(entry.media)) return [];
  return entry.media.slice(0, 4).flatMap(item => {
    try {
      const url = new URL(secureUrl(item.url, rule.mediaOrigin));
      if (url.search || !["photo", "video"].includes(item.kind) || item.approved !== true) return [];
      return [{ kind: item.kind, url: url.href }];
    } catch { return []; }
  });
}
function normalize(feed, rule) {
  if (feed?.complete !== true || feed.origin !== rule.origin ||
      !Array.isArray(feed.products) || feed.products.length > 10000)
    throw Error("Invalid review export");
  const data = {}, seen = new Set();
  for (const group of feed.products) {
    const product = group.externalId;
    if (!product || typeof product !== "string" || product.trim() !== product ||
        product.length > 512 || data[hash(product)]) throw Error("Invalid product identity");
    if (rule.rights === "aggregate") {
      if (!(group.rating >= 1 && group.rating <= 5 && Number.isFinite(group.rating)) ||
          !Number.isSafeInteger(group.count) || group.count < 1) throw Error("Invalid rating");
      data[hash(product)] = { rating: group.rating, count: group.count };
      continue;
    }
    if (rule.rights !== "reviews" || !Array.isArray(group.reviews)) throw Error("Invalid reviews");
    const rows = [];
    for (const item of group.reviews) {
      if (item.published !== true) continue;
      if (typeof item.id !== "string" || !item.id.trim() || item.id.length > 256 ||
          !Number.isInteger(item.rating) || item.rating < 1 || item.rating > 5 ||
          typeof item.date !== "string" || !(Date.parse(item.date) <= Date.now()))
        throw Error("Invalid review");
      const key = hash(item.id.trim());
      if (seen.has(key)) throw Error("Ambiguous review");
      seen.add(key);
      // Only public, redistributable data. Unusable prose does not change the rating.
      rows.push({ id: key, rating: item.rating, date: new Date(item.date),
        title: clean(item.title, 180), comment: clean(item.comment, 3000),
        name: rule.allowAliases === true ? clean(item.publicAlias, 40) : "",
        size: clean(item.size, 40), color: clean(item.color, 60), verified: item.verifiedPurchase === true,
        helpful: Number.isSafeInteger(item.helpful) && item.helpful > 0 ? item.helpful : 0,
        media: media(item, rule) });
    }
    rows.sort((a,b) => b.date - a.date);
    const count = rows.length;
    data[hash(product)] = { rows, count, rating: count ?
      Math.round(rows.reduce((sum, item) => sum + item.rating, 0) * 10 / count) / 10 : null };
  }
  if (Buffer.byteLength(JSON.stringify(data)) > 8000000) throw Error("Review export too large");
  return data;
}
const active = rule => Connection.exists({ _id: rule.connection, origin: rule.origin,
  supplier: rule.supplier, paused: { $ne: true } });
async function refresh(rule, fetchFeed = readPublic) {
  if (rule.rights === "link" || !(Date.parse(rule.until) > Date.now()) || !(await active(rule))) return;
  const lease = new Date(Date.now() + 120000);
  const where = { _id: rule.key, lease };
  await Snapshot.updateOne({ _id: rule.key }, { $setOnInsert: { next: new Date(0),
    lease: new Date(0), freshUntil: new Date(Date.now()+24*HOUR) } }, { upsert: true });
  const now = new Date();
  if (!(await Snapshot.updateOne({ _id: rule.key, next: { $lte: now }, lease: { $lt: now } },
      { $set: { lease } })).modifiedCount) return;
  try {
    const { buffer } = await fetchFeed(rule.feed, false, {
      origin: new URL(rule.feed).origin, types: ["application/json"], maxBytes: 3000000,
      beforeRedirect: async () => { throw Error("Unexpected redirect"); },
    });
    const data = normalize(JSON.parse(buffer.toString("utf8")), rule);
    await Snapshot.updateOne(where, { $set: { data, checked: now,
      lease: new Date(0), next: new Date(+now + HOUR),
      freshUntil: new Date(Math.min(+now + 24*HOUR, Date.parse(rule.until))) }, $unset: { lastFailure: 1 } });
  } catch (error) {
    await Snapshot.updateOne(where, { $set: { lastFailure: now, next: new Date(+now + 900000),
      lease: new Date(0) } });
    throw error;
  }
}
function start() {
  const feeds = settings().filter(rule => rule.rights !== "link");
  if (!feeds.length) return () => {};
  let stopped = false, work;
  function tick() {
    if (work || stopped) return;
    work = (async () => {
      for (const feed of feeds) {
        if (stopped) return;
        try { await refresh(feed); }
        catch { console.warn("Review sync failed", feed.connection); }
      }
    })().finally(() => { work = null; });
  }
  tick();
  const timer = setInterval(tick, 60000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); return work; };
}
async function forProduct(product, page = 1, photos = false) {
  const feeds = settings();
  if (!feeds.length || !product.partnerListing) return null;
  const row = await Listing.findOne({ _id: product.partnerListing, product: product._id })
    .select("externalId connection canonical").lean();
  const rule = feeds.find(item => item.connection === String(row?.connection));
  if (!rule || !row.externalId || !(await active(rule))) return null;
  const source = rule.source;
  if (rule.rights === "link") {
    if (!row.canonical) return null;
    const url = new URL(secureUrl(row.canonical, rule.origin));
    return { source, link: url.origin + url.pathname };
  }
  const key = hash(row.externalId);
  const doc = await Snapshot.findOne({ _id: rule.key, freshUntil: { $gt: new Date() } })
    .select("data." + key).lean();
  const group = doc?.data?.[key];
  if (!group?.count || !(Date.parse(rule.until) > Date.now())) return null;
  const rows = (group.rows || []).filter(item => !photos || item.media.some(m => m.kind === "photo"));
  const start = (page - 1) * 10;
  return { source, count: group.count, rating: group.rating, hasRows: !!group.rows,
    reviews: rows.slice(start, start + 10), more: rows.length > start + 10 };
}
module.exports = { settings, normalize, start, refresh, forProduct, Snapshot };
