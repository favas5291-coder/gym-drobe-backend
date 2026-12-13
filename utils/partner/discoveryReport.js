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
async function report(source) {
  const connection = source._id;
  const job = await Job.findOne({ connection })
    .sort({ createdAt: -1 })
    .select(
      "page discovered status discoveryMethod expected discoverySkipped discoveryReasons failed createdAt",
    )
    .lean();
  const [data] = await Listing.aggregate([
    { $match: { connection } },
    {
      $group: {
        _id: null,
        records: { $sum: 1 },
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
      ...job,
      _id: undefined,
    }),
  );
}
module.exports = { key, report, problem };
