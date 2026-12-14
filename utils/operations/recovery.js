"use strict";

const { Listing, Connection, Audit } = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const { day } = require("./ledger");

// Only known categories cross the reporting boundary. In particular, never
// expose arbitrary supplier responses or listing.problem to the dashboard.
const reasons = {
  mrp: "Verified MRP missing",
  conflict: "Official variant prices disagree",
  units: "Single-unit supply or quantity feed unconfirmed",
  feed: "Inventory feed required",
  stock: "Stock verification pending",
  dispatch: "Supplier or dispatch unconfirmed",
  price: "Price verification pending",
  other: "Listing requires review",
};
const causes = new Map([
  ["A verified MRP is missing.", "mrp"],
  ["Official variant prices disagree.", "conflict"],
  ["Confirm single-unit fulfilment or connect a quantity feed.", "units"],
  ["Connect an authoritative inventory feed.", "feed"],
  ["Stock verification pending.", "stock"],
  ["Supplier dispatch readiness is unconfirmed.", "dispatch"],
  ["Verify the supplier and enable direct dispatch.", "dispatch"],
]);

// Public previews deliberately have zero checkout stock. Read the same
// upstream observations as publicPreview. Expired or deferred options
// cannot count as currently available, nor prove a complete sellout.
function classify(row, now) {
  const known = causes.get(row.problem);
  const reason = known || (row.mrpMissing ? "mrp" :
    ["stock", "price"].includes(row.pending) ? row.pending : "other");
  const valid = Number.isFinite(row.expires) && row.expires > +now &&
    ["stock", "price"].includes(row.pending) && !row.failed;
  const states = valid && Array.isArray(row.states) ? row.states : [];
  const stock = states.includes("available") ? "withStock" :
    states.length && states.every((state) => state === "sold") ? "soldOut" : "unknown";
  return { stock, reason, missingMRP: reason === "mrp" || row.mrpMissing === true };
}

const empty = () => ({ restricted: 0, withStock: 0, soldOut: 0, unknown: 0 });
const group = () => ({ ...empty(), reasons: new Map(), missingMRP: 0, paused24h: 0, recovered24h: 0 });
function add(target, result) {
  const { reason, stock, missingMRP } = result;
  if (!target.reasons.has(reason))
    target.reasons.set(reason, { code: reason, label: reasons[reason], ...empty() });
  const issue = target.reasons.get(reason);
  target.restricted++;
  target[stock]++;
  issue.restricted++;
  issue[stock]++;
  if (missingMRP) target.missingMRP++;
}
const priority = (a, b) => b.withStock - a.withStock || b.restricted - a.restricted;
const finish = (result) => ({ ...result, reasons: [...result.reasons.values()].sort(priority) });

function build(now) {
  const totals = group();
  const brands = new Map();
  function brand(id) {
    const key = String(id);
    if (!brands.has(key)) brands.set(key, { connection: key, ...group() });
    return brands.get(key);
  }
  return {
    listing(row) {
      const result = classify(row, now);
      const target = brand(row.connection);
      add(totals, result);
      add(target, result);
      if (row.lastVerified instanceof Date && row.lastVerified <= now &&
        (!target.lastVerified || row.lastVerified > target.lastVerified))
        target.lastVerified = row.lastVerified;
    },
    event({ _id, count, last }) {
      const key = _id.type === "purchase-recovered" ? "recovered24h" : "paused24h";
      const target = brand(_id.connection);
      target[key] += count;
      totals[key] += count;
      if (!target.lastTransition || last > target.lastTransition) target.lastTransition = last;
    },
    keys: () => [...brands.keys()],
    report(connections) {
      const sources = new Map(connections.map((source) => [String(source._id), source]));
      const rows = [...brands.values()].map((row) => {
        const source = sources.get(row.connection);
        const name = [source?.brand, source?.name].find((value) =>
          typeof value === "string" && /^[\p{L}\p{M}0-9_.&' ()+-]{1,100}$/u.test(value));
        return {
          ...finish(row),
          name: name || "Brand " + row.connection.slice(-6),
          connected: Boolean(source),
          paused: source?.paused === true,
          lastStockSync: source?.lastStockSync || null,
          lastPriceSync: source?.lastPriceSync || null,
        };
      }).sort(priority);
      return { checkedAt: now, totals: finish(totals), brands: rows };
    },
  };
}

async function transitions(since, until) {
  return Audit.aggregate([
    { $match: {
      type: { $in: ["purchase-recovered", "purchase-paused"] },
      connection: { $type: "objectId" }, listing: { $type: "objectId" },
      createdAt: { $gte: since, $lt: until },
    } },
    { $group: {
      _id: { type: "$type", connection: "$connection", listing: "$listing" },
      last: { $max: "$createdAt" },
    } },
    { $group: {
      _id: { type: "$_id.type", connection: "$_id.connection" },
      count: { $sum: 1 }, last: { $max: "$last" },
    } },
  ]).option({ maxTimeMS: 4000 });
}

async function scan(now) {
  const report = build(now);
  // Keep only a small projection per linked preview. Ignore an orphan,
  // relinked, archived or deliberately withdrawn product.
  const rows = Product.aggregate([
    { $match: {
      isActive: false, catalogueOnly: true, partnerArchived: { $ne: true },
      partnerListing: { $type: "objectId" },
    } },
    { $project: {
      partnerListing: 1, expires: "$previewStatus.expires", pending: "$previewStatus.pending",
      states: { $map: {
        input: { $cond: [{ $isArray: "$previewStatus.options" }, "$previewStatus.options", []] },
        as: "option", in: { $ifNull: ["$$option.state", "unknown"] },
      } },
    } },
    { $lookup: {
      from: Listing.collection.name, localField: "partnerListing", foreignField: "_id",
      pipeline: [
        { $match: {
          connection: { $type: "objectId" }, discontinued: { $ne: true },
          publicationState: { $nin: ["protected", "excluded"] },
          "overrides.unpublish": { $ne: true },
        } },
        { $project: {
          connection: 1, product: 1, problem: 1, mrpMissing: 1, lastVerified: 1,
          failed: { $gt: ["$verificationError", ""] },
        } },
      ], as: "listing",
    } },
    { $unwind: "$listing" },
    { $match: { $expr: { $eq: ["$listing.product", "$_id"] } } },
    { $project: {
      connection: "$listing.connection", problem: "$listing.problem",
      mrpMissing: "$listing.mrpMissing", lastVerified: "$listing.lastVerified",
      failed: "$listing.failed", states: 1, pending: 1, expires: 1,
    } },
  ]).option({ maxTimeMS: 6000 }).cursor({ batchSize: 200 });
  for await (const row of rows) report.listing(row);
  for (const event of await transitions(new Date(+now - day), now)) report.event(event);
  const connections = await Connection.find({ _id: { $in: report.keys() } })
    .select("brand name lastStockSync lastPriceSync paused").maxTimeMS(4000).lean();
  return report.report(connections);
}

module.exports = { build, classify, scan, transitions };
