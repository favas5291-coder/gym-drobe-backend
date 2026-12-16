"use strict";
const { createHash } = require("node:crypto");
const { Listing, Job } = require("../../models/PartnerImport");
const key = (id) =>
  createHash("sha256").update(String(id)).digest("hex").slice(0, 12);
function problem(message = "") {
  if (!message) return;
  if (/robots|crawl permission/i.test(message)) return "policy";
  if (/denied|authorized feed/i.test(message)) return "access";
  if (/rate.limit|temporarily/i.test(message)) return "backoff";
  if (/origin/i.test(message)) return "origin";
  if (/timed out|timeout/i.test(message)) return "timeout";
  if (/xml|sitemap/i.test(message)) return "sitemap";
  if (/size|limit/i.test(message)) return "size";
  return "review";
}
// No supplier credentials, product details, pricing amounts or raw error text.
function counts(messages) {
  const buckets = {};
  for (const { _id, total } of messages) {
    const label = [
      [/existing editor/i, "manual"],
      [/SKU|different source|same product|identity|duplicate key/i, "identity"],
      [/ambiguous size/i, "ambiguousOptions"],
      [/variant name/i, "variantLabel"],
      [/variant|option|size|colour/i, "options"],
      [/MRP/i, "mrp"],
      [/photo|image|media/i, "media"],
      [/stock|quantity|availability/i, "inventory"],
      [/price|promotion|INR/i, "price"],
      [/category|gender/i, "classification"],
      [/brand|supplier/i, "supplier"],
      [/validation/i, "validation"],
    ].find(([pattern]) => pattern.test(_id))?.[1] || (_id ? "other" : "noIssue");
    buckets[label] = (buckets[label] || 0) + total;
  }
  return buckets;
}
async function report(source) {
  const connection = source._id;
  const job = await Job.findOne({ connection })
    .sort({ createdAt: -1 })
    .select(
      "issues page discovered mode status stage issue methodA methodB recovered duplicates discoveryMethod expected discoverySkipped discoveryReasons failed createdAt",
    )
    .lean();
  const [data] = await Listing.aggregate([
    { $match: { connection } },
    {
      $group: {
        _id: null,
        records: { $sum: 1 },
        photos: { $sum: { $cond: [{ $isArray: "$source.images" }, { $size: "$source.images" }, 0] } },
        ...Object.fromEntries(["in", "partial", "out", "unknown"].map(state => [
          "stock_" + state,
          { $sum: { $cond: [{ $eq: ["$inventory.state", state] }, 1, 0] } },
        ])),
        linked: {
          $sum: { $cond: [{ $eq: [{ $type: "$product" }, "objectId"] }, 1, 0] },
        },
        variants: { $sum: { $size: { $ifNull: ["$source.variants", []] } } },
        priced: { $sum: { $size: { $ifNull: ["$pricingDetails", []] } } },
        pricedProducts: {
          $sum: {
            $cond: [
              { $gt: [{ $size: { $ifNull: ["$pricingDetails", []] } }, 0] },
              1,
              0,
            ],
          },
        },
        awaitingApproval: {
          $sum: { $cond: [{ $eq: ["$publicationState", "approval"] }, 1, 0] },
        },
        mrpHold: {
          $sum: { $cond: [{ $eq: ["$problem", "A verified MRP is missing."] }, 1, 0] },
        },
        readyForApproval: {
          $sum: { $cond: [{ $eq: ["$problem", "Ready for publication approval."] }, 1, 0] },
        },
        mrpMissing: { $sum: { $cond: ["$mrpMissing", 1, 0] } },
        blocked: {
          $sum: { $cond: [{ $eq: ["$publicationState", "blocked"] }, 1, 0] },
        },
        errors: {
          $sum: { $cond: [{ $gt: ["$verificationError", ""] }, 1, 0] },
        },
      },
    },
    { $project: { _id: 0 } },
  ]);
  const unlinked = await Listing.aggregate([
    { $match: { connection, product: null } },
    { $group: { _id: "$problem", total: { $sum: 1 } } },
  ]);
  const { issues = [], ...summary } = job || {};
  console.info(
    "Discovery health",
    JSON.stringify({
      key: key(connection),
      awaiting: source.awaitingPublication,
      paused: !!source.paused,
      interval: source.interval,
      next: source.nextRun,
      issue: problem(source.lastError),
      ...(data || { records: 0 }),
      ...summary,
      unlinked: counts(unlinked),
      recentJobIssues: counts(issues.map(_id => ({ _id, total: 1 }))),
      _id: undefined,
    }),
  );
}
module.exports = { key, report, problem };
