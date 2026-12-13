"use strict";
const {
  Listing,
  Connection,
  Job,
  Audit,
} = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const { readPublic } = require("../productSource");
const { secureUrl } = require("./access");

// Aggregate from the same product records customers read. Keep private prices,
// supplier data, tokens and identities out of worker logs and daily digests.
async function health(now = Date.now()) {
  const count = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });
  const [totals] = await Listing.aggregate([
    {
      $lookup: {
        from: Product.collection.name,
        localField: "product",
        foreignField: "_id",
        as: "items",
        pipeline: [
          {
            $project: {
              isActive: 1,
              partnerListing: 1,
              image: 1,
              category: 1,
              price: 1,
              colors: 1,
              colorImages: 1,
            },
          },
        ],
      },
    },
    { $set: { p: { $arrayElemAt: ["$items", 0] } } },
    {
      $set: {
        linked: {
          $and: [
            { $eq: ["$p.partnerListing", "$_id"] },
            { $eq: ["$p.isActive", true] },
          ],
        },
      },
    },
    {
      $group: {
        _id: null,
        monitored: { $sum: 1 },
        activeImports: count("$linked"),
        missingMRP: count({
          $regexMatch: {
            input: { $ifNull: ["$problem", ""] },
            regex: /verified MRP is missing/i,
          },
        }),
        heldForApproval: count("$publicationHold"),
        missingListing: count({
          $and: [
            { $eq: ["$publicationState", "published"] },
            { $not: ["$linked"] },
          ],
        }),
        invalidLiveData: count({
          $and: [
            "$linked",
            {
              $or: [
                { $not: ["$p.image"] },
                { $not: ["$p.category"] },
                { $not: [{ $gt: ["$p.price", 0] }] },
              ],
            },
          ],
        }),
        brokenPhoto: count({
          $and: ["$linked", { $eq: ["$mediaHealth.broken", true] }],
        }),
        missingColourPhotos: count({
          $and: [
            "$linked",
            {
              $gt: [
                { $size: { $ifNull: ["$p.colors", []] } },
                { $size: { $ifNull: ["$p.colorImages", []] } },
              ],
            },
          ],
        }),
        verificationErrors: count({ $gt: ["$verificationError", ""] }),
      },
    },
    { $project: { _id: 0 } },
  ]);
  const [expiredApprovals, stalledJobs, overdueBrands] = await Promise.all([
    Connection.countDocuments({ "mrpPolicy.until": { $lte: now } }),
    Job.countDocuments({
      active: true,
      status: "running",
      leaseUntil: { $lt: new Date(now - 60000) },
    }),
    Connection.countDocuments({
      paused: { $ne: true },
      nextRun: { $type: "date", $lt: new Date(now - 300000) },
    }),
  ]);
  return { ...totals, expiredApprovals, stalledJobs, overdueBrands };
}

// Rotate one approved Shopify CDN image at a time, without downloading any
// picture bytes. Only a conclusive 404 or 410 is evidence of missing media.
async function checkPhoto(now = Date.now(), read = readPublic) {
  const row = await Listing.findOneAndUpdate(
    {
      publicationState: "published",
      $or: [
        { "mediaHealth.due": { $exists: false } },
        { "mediaHealth.due": { $lte: new Date(now) } },
      ],
    },
    { $set: { "mediaHealth.due": new Date(now + 6 * 3600000) } },
    {
      sort: { "mediaHealth.due": 1 },
      returnDocument: "after",
      timestamps: false,
    },
  )
    .select(
      "applied.fields.image applied.fields.colorImages connection mediaHealth source.images",
    )
    .lean();
  if (!row) return;
  const fields = row.applied?.fields;
  const known = new Set(row.source?.images || []);
  const urls = [
    ...new Set([
      fields?.image,
      ...(fields?.colorImages || []).flatMap((o) => o.images || []),
    ]),
  ].filter(
    (u) =>
      known.has(u) &&
      typeof u === "string" &&
      u.startsWith("https://cdn.shopify.com/"),
  );
  const index = (row.mediaHealth?.index || 0) % urls.length;
  if (!urls.length) return;
  const url = secureUrl(urls[index], "https://cdn.shopify.com");
  let broken = false;
  try {
    await read(url, true, {
      headOnly: true,
      origin: "https://cdn.shopify.com",
      types: ["image/jpeg", "image/png", "image/webp", "image/avif"],
    });
  } catch (e) {
    if (![404, 410].includes(e.httpStatus)) return;
    broken = true;
  }
  const result = await Listing.updateOne(
    { _id: row._id, "mediaHealth.due": row.mediaHealth.due },
    {
      $set: {
        "mediaHealth.index": broken ? index : index + 1,
        "mediaHealth.broken": broken,
        "mediaHealth.at": new Date(now),
      },
    },
    { timestamps: false },
  );
  if (result.modifiedCount && broken && !row.mediaHealth?.broken)
    await Audit.create({
      connection: row.connection,
      listing: row._id,
      type: "missing-photo",
      message:
        "A brand photo is no longer available. Review its gallery or refresh the source.",
    });
}
module.exports = { health, checkPhoto };
