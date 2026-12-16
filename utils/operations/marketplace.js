"use strict";

// A read-only view of the partner catalogue. Dates filter recorded activity,
// never present-day stock or approvals. The same predicates drive every tile
// and its product list. No customer, cost or raw failure data is returned.
const { Audit } = require("../../models/PartnerImport");
const { day, dateKey, startOf } = require("./ledger");
const { team, catalogue, hold } = require("./departments");
const { state: worker } = require("../partner/operators");
const { plain } = require("../partner/product");
const { load } = require("./marketplaceSnapshot");

const pageSize = 20;
const restrictions = {
  ...catalogue,
  retired: ["listing", "Discontinued by the brand", "Keep retired until the supplier confirms a return."],
  protected: ["listing", "Listing protected", "Review publication controls and administrator overrides."],
  link: ["research", "Missing reciprocal product link", "Check that the supplier listing and store product identify each other."],
};
const metrics = ["discovered", "imported", "added", "adding", "queued", "visible", "shoppable",
  "variants", "activated", "sold", "held", "mrp", "unknown", "errors", "updated", "inspected"];
const bad = () => { throw Object.assign(Error("Choose valid marketplace filters."), { filter: true }); };
function midnight(key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) bad();
  const d = new Date(key + "T00:00:00+05:30");
  if (!Number.isFinite(+d) || dateKey(d) !== key) bad();
  return +d;
}

function filters(query, now) {
  const { period = "today", metric, brand, page = "1", active = "0", from, to } = query;
  if (Object.values(query).some(v => typeof v !== "string") ||
      !["today", "yesterday", "7d", "30d", "custom"].includes(period) ||
      metric !== undefined && !metrics.includes(metric) ||
      brand !== undefined && !/^[a-f0-9]{24}$/.test(brand) ||
      !/^[1-9]\d{0,5}$/.test(page) || !["0", "1"].includes(active)) bad();
  const today = +startOf("today", now);
  let start = today, end = +now;
  if (period === "yesterday") { start -= day; end = today; }
  if (period === "7d") start -= 6 * day;
  if (period === "30d") start -= 29 * day;
  if (period === "custom") {
    start = midnight(from);
    const last = midnight(to);
    if (last > today || last < start || last - start > 365 * day) bad();
    end = Math.min(last + day, +now);
  }
  return { brand, period, metric, page: Number(page), active: active === "1",
    since: new Date(start), until: new Date(end) };
}

// Aggregate by listing, not by check. Repeated imports and repeated successes
// must not inflate the number of distinct products activated in the window.
// Share a single moving window for the common case (polling today's activity).
// Rebuild on a filter change / full refresh. Overlap the last minute to include
// audit records written by a transaction that was still open at the last poll.
let history;
async function activity({ since, until }, snapshot) {
  const { db, base } = snapshot;
  const prior = history?.db === db && history.base === base && +history.since === +since &&
    +history.until <= +until ? history : null;
  if (prior && +prior.until === +until) return prior.events;
  const from = prior ? new Date(Math.max(+since, +prior.until - 60000)) : since;
  const rows = await Audit.aggregate([
    { $match: { type: { $in: ["updated", "first-activation", "purchase-recovered"] },
      listing: { $type: "objectId" }, connection: { $type: "objectId" },
      createdAt: { $gte: from, $lt: until } } },
    { $group: { _id: { connection: "$connection", listing: "$listing" },
      updated: { $max: { $cond: [{ $eq: ["$type", "updated"] }, "$createdAt", null] } },
      activated: { $max: { $cond: [{ $ne: ["$type", "updated"] }, "$createdAt", null] } } } },
  ]).option({ maxTimeMS: 5000 });
  const events = new Map(prior?.events);
  for (const row of rows) {
    const key = String(row._id.listing);
    const old = events.get(key);
    if (old && String(old._id.connection) === String(row._id.connection)) {
      row.updated ||= old.updated;
      row.activated ||= old.activated;
    }
    events.set(key, row);
  }
  history = { db, base, since, until, events };
  return events;
}

function reason(row, store, source, failure) {
  if (row.discontinued) return "retired";
  if (row.overrides?.unpublish || ["protected", "excluded"].includes(row.publicationState)) return "protected";
  if (!store && row.product) return "link";
  if (failure || row.verificationError || source.feed && source.lastError) return "source";
  if (row.mediaHealth?.broken) return "photo";
  if (!store) return hold(row) || "other";
  if (row.publicationHold || source.awaitingPublication) return "approval";
  if (!source.ready.length || source.paused || store.noDelivery || store.supplier !== String(source.supplier)) return "dispatch";
  if (!row.hasInventory) return "stock";
  if (row.problem || row.publicationState && row.publicationState !== "published" || !store.active)
    return hold(row) || "other";
  // A missing MRP for a different size cannot disqualify a released selection.
  return null;
}

function summary(data, selection, events) {
  const { since, until, period, metric, asOf = data.asOf } = selection;
  const within = d => d instanceof Date && d >= since && d < until;
  const brands = data.brands.map(({ id, name }) => ({ id, name }));
  const chosen = data.brands.filter(b => (!selection.brand || b.id === selection.brand) &&
    (!selection.active || b.status.active));
  const sources = new Map(chosen.map(c => [c.id, c]));
  const jobs = chosen.map(b => b.status);
  const active = new Map(chosen.filter(c => c.source.job?.active).map(c => [c.id, c.source.job]));
  const workers = ["inventory", "pricing"].map(id => ({
    id, ...worker(id, data.operators.find(x => x._id === id), chosen.map(b => b.source), active, +asOf),
  }));
  const counts = Object.fromEntries(metrics.map(k => [k, 0]));
  counts.brands = chosen.length;
  const matches = [];
  function detail(b, row) {
    matches.push({ brand: b.id, brandName: b.name, visible: false, productId: null, ...row });
  }
  for (const b of chosen) {
    counts.adding += b.status.adding;
    counts.queued += b.status.queued;
    for (const row of b.candidates) if (metric === row.state) detail(b, {
      ...row, state: metric === "adding" ? "Adding" : "Queued",
      owner: team("research").lead, reason: "New supplier identity. Import pending.",
    });
  }
  const failures = new Map(data.failures.map(f => [f.connection + ":" + f.identity, f]));
  for (const [id, row] of data.listings) {
    const b = sources.get(String(row.connection));
    if (!b) continue;
    const failure = failures.delete(b.id + ":" + row.externalId);
    const p = data.products.get(String(row.product));
    const linked = p?.listing === id && !p.archived ? p : null;
    const code = reason(row, linked, b.source, failure);
    const sold = !code && linked.sold && !linked.order;
    const shoppable = !code && linked.order;
    const visible = !!(linked && !row.discontinued && (linked.active || linked.preview));
    const event = events.get(id);
    const history = String(event?._id.connection) === b.id ? event : undefined;
    const flags = {
      discovered: true, imported: !!linked, visible, shoppable, variants: shoppable, sold,
      held: !sold && !shoppable,
      mrp: !row.discontinued && (row.mrpMissing || code === "mrp"),
      unknown: !row.discontinued && (failure || row.verificationError ||
        !["in", "partial", "out"].includes(row.inventory?.state) ||
        linked?.preview && !(linked.expires > +asOf)),
      errors: failure || row.verificationError || row.mediaHealth?.broken || code === "link",
      added: linked && within(linked.createdAt), inspected: within(row.lastVerified),
      activated: !!history?.activated, updated: !!history?.updated,
    };
    for (const key of metrics) {
      if (!flags[key]) continue;
      if (key !== "variants") counts[key]++;
      else if (linked.variants == null) counts.variants = null;
      else if (counts.variants != null) counts.variants += linked.variants;
    }
    if (!flags[metric]) continue;
    const issue = metric === "mrp" ? "mrp" : metric === "unknown" ? "stock" :
      code || (flags.held ? "other" : null);
    const [role, description, next] = restrictions[issue] || [];
    detail(b, {
      id, name: linked?.name || (typeof row.source?.name === "string" && plain(row.source.name, 140)) || "Unnamed product",
      productId: visible ? linked._id : null, visible, variants: shoppable ? linked.variants : 0,
      state: shoppable ? "Shoppable" : sold ? "Sold out" : "On hold",
      owner: team(role || (sold ? "inventory" : "checkout")).lead, reason: description, next,
      at: metric === "added" ? linked.createdAt : history?.[metric] || row.lastVerified || null,
    });
  }
  // Some failed identities never reached the listings collection. Do not
  // publish their raw identity or error (either may contain a private URL).
  for (const f of failures.values()) {
    const b = sources.get(String(f.connection));
    if (!b) continue;
    counts.errors++;
    if (metric === "errors") detail(b, { id: String(f._id), name: "Unmatched supplier entry",
      owner: team("research").lead, state: "Import failed", reason: catalogue.source[1],
      next: catalogue.source[2], at: f.updatedAt });
  }
  let result = null;
  if (metric) {
    matches.sort((a, b) => (+b.at || 0) - (+a.at || 0) || a.id.localeCompare(b.id));
    const total = matches.length, pages = Math.ceil(total / pageSize);
    const page = Math.min(selection.page, pages || 1);
    result = { metric, page, pages, total, rows: matches.slice((page - 1) * pageSize, page * pageSize) };
  }
  return { asOf, since, until, period, counts, brands, jobs, workers, detail: result };
}

async function report(query, now = new Date()) {
  filters(query, now); // Reject invalid input before reading any data.
  const data = await load(now);
  const selection = filters(query, data.asOf);
  const events = await activity(selection, data);
  return summary(data, selection, events);
}

module.exports = { filters, report, summary };
