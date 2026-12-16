"use strict";

// An old inactive product is ambiguous. Only a worker-recorded interruption
// can be resumed after a previous sale. Admin actions always take precedence.
function protectedListing(row, product, source) {
  // Recover an interrupted active -> preview transition only when it is
  // demonstrably a public system preview under the matching brand approval.
  // An inactive editor product is never sufficient evidence of a hold.
  const managedPreview = row.publicationState === "published" &&
    product?.isActive === false && product.catalogueOnly === true &&
    ["stock", "price"].includes(product.previewStatus?.pending) &&
    !row.publicationHold && source?.autoPublish === true &&
    source.releaseWhenReady === true && !source.awaitingPublication &&
    !source.paused && require("./storeVisibility").authorized(source);
  // A reviewed reversal can be selected again after a fresh check. Do not
  // mistake an inactive editor item or a different hold for a reversal.
  const reversal = row.reversedAt && row.publicationHold && row.publicationState === "approval";
  return Boolean(
    row.discontinued ||
    row.publicationState === "protected" ||
    row.overrides?.unpublish ||
    product?.partnerArchived ||
    (row.applied?.everPublished &&
      !product?.isActive && !managedPreview && !reversal &&
      !["blocked", "approved"].includes(row.publicationState)),
  );
}
function decide(row, product, source, job, reason) {
  if (protectedListing(row, product, source))
    return { active: false, state: "protected" };
  if (row.publicationState === "excluded")
    return { active: false, state: "excluded" };
  if (reason)
    return {
      active: false,
      state:
        row.publicationHold && row.publicationState !== "blocked"
          ? "approval"
          : "blocked",
    };
  if (source.awaitingPublication || source.paused) return { active:false, state:"approval" };
  if (product.isActive) return { active: true, state: "published" };
  // A verified supplier submission can clear a system hold only with the
  // saved release policy. Legacy holds with no recorded state need approval.
  const automatic =
    source.autoPublish === true && source.releaseWhenReady === true;
  const waiting =
    row.publicationState === "blocked" || row.publicationState === "approval";
  if (row.publicationHold && !(automatic && row.publicationState === "blocked"))
    return { active: false, state: "approval" };
  if (
    waiting &&
    ((product.catalogueOnly && !automatic) ||
      (!row.applied?.everPublished && source.releaseWhenReady === false)) &&
    job.mode !== "publish"
  )
    return { active: false, state: "approval" };
  const granted = source.autoPublish || job.mode === "publish";
  return granted
    ? { active: true, state: "published" }
    : { active: false, state: "approval" };
}
function selection(rows, keys, release) {
  const groups = { approved: [], excluded: [], waiting: [], held: [] };
  for (const row of rows) {
    if (row.published || row.protected || (row.reversed && !keys.has(row.key))) continue;
    if (row.publicationState === "excluded")
      groups.excluded.push(row.listingId);
    else if (keys.has(row.key)) groups.approved.push(row.listingId);
    else if (!row.issues.length) groups.excluded.push(row.listingId);
    else if (release) groups.waiting.push(row.listingId);
    else groups.held.push(row.listingId);
  }
  return groups;
}

// These checks can be repeated without granting commercial permissions.
function canRetry(row) {
  if (row.published || row.protected || row.excluded) return false;
  const refresh =
    /refresh original|refresh stock|missing.*(?:photograph|variant|stock)|photograph.*unavailable|photographs are missing|stock quantity|check current price|current-price feed|temporary|availability unknown|refresh the selling price|original price is missing|connect inventory endpoint/i;
  return (
    row.issues.length > 0 && row.issues.every((issue) => refresh.test(issue))
  );
}
function catalogue(rows, source) {
  const open = rows.filter((r) => !r.published);
  return {
    found: rows.length,
    published: rows.length - open.length,
    waiting: open.length,
    ready: open.filter((r) => !r.issues.length).length,
    missingMrp: open.filter((r) => r.issues.includes("Supply verified MRP"))
      .length,
    protected: open.filter((r) => r.protected).length,
    excluded: open.filter((r) => r.excluded).length,
    retryable: open.filter(canRetry).length,
    autoRelease:
      source.autoPublish === true && source.releaseWhenReady === true,
  };
}

// This describes the whole catalogue at commit time. Job counters describe
// only work done by the current operation, which may cover a single subset.
async function snapshot(connection, session = null) {
  const { Listing } = require("../../models/PartnerImport");
  const Product = require("../../models/Product");
  const [result] = await Listing.aggregate([
    { $match: { connection } },
    {
      $lookup: {
        from: Product.collection.name,
        localField: "product",
        foreignField: "_id",
        pipeline: [
          { $project: { isActive: 1, partnerListing: 1, partnerArchived: 1 } },
        ],
        as: "item",
      },
    },
    { $set: { p: { $arrayElemAt: ["$item", 0] } } },
    {
      $set: {
        live: {
          $and: [
            { $eq: ["$p.isActive", true] },
            { $ne: ["$p.partnerArchived", true] },
            { $eq: ["$p.partnerListing", "$_id"] },
          ],
        },
      },
    },
    {
      $group: {
        _id: null,
        found: { $sum: 1 },
        published: { $sum: { $cond: ["$live", 1, 0] } },
        missingMrp: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $not: ["$live"] },
                  {
                    $ifNull: [
                      "$mrpMissing",
                      {
                        $regexMatch: {
                          input: { $ifNull: ["$problem", ""] },
                          regex: /verified MRP is missing/i,
                        },
                      },
                    ],
                  },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ]).session(session);
  const { found = 0, published = 0, missingMrp = 0 } = result || {};
  return { found, published, waiting: found - published, missingMrp };
}
const nameKey = (name) =>
  String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
function reviewMatches(rows, products) {
  const known = new Set(rows.map((r) => nameKey(r.name)));
  const counts = new Map();
  for (const p of products)
    counts.set(nameKey(p.name), (counts.get(nameKey(p.name)) || 0) + 1);
  return products.flatMap((p) => {
    const key = nameKey(p.name);
    const reason =
      counts.get(key) > 1 || known.has(key)
        ? "Same name on another listing. Compare colours, sizes and audience before linking."
        : "Manual listing outside the connected catalogue. Check its brand before making changes.";
    return [{ name: p.name, id: String(p._id), reason }];
  });
}
async function catalogueAlerts(source, rows) {
  const brand = String(
    source.brand || rows[0]?.brand || source.name || "",
  ).trim();
  if (!brand) return [];
  const products = await require("../../models/Product")
    .find({
      brand: {
        $regex: "^" + brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
        $options: "i",
      },
      isActive: true,
      partnerListing: null,
    })
    .select("name")
    .limit(100)
    .lean();
  return reviewMatches(rows, products);
}
module.exports = {
  protectedListing,
  decide,
  selection,
  catalogue,
  canRetry,
  snapshot,
  reviewMatches,
  catalogueAlerts,
};
