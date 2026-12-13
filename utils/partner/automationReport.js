"use strict";

const {
  Audit,
  Job,
  Listing,
  Connection,
} = require("../../models/PartnerImport");
const day = 86400000;
const ist = 19800000;
const cutoff = 4 * 3600000 - ist;

// The worker reports an hour after the usual 03:00 IST checks. A late wake-up
// must not shift the boundary and double-count yesterday's events.
function reportPeriod(now) {
  const end = Math.floor((+now - cutoff) / day) * day + cutoff;
  return {
    key: new Date(end + ist).toISOString().slice(0, 10),
    start: new Date(end - day),
    end: new Date(end),
  };
}

const attentionQuery = {
  discontinued: { $ne: true },
  publicationState: { $nin: ["protected", "excluded"] },
  "overrides.unpublish": { $ne: true },
  $or: [
    { problem: { $gt: "" } },
    { verificationError: { $gt: "" } },
    { publicationState: { $in: ["blocked", "approval"] } },
    { "mediaHealth.broken": true },
  ],
};

const keyOf = (v) => JSON.stringify([v.size || "", v.color || ""]);
function offers(fields) {
  const result = new Map();
  const flags = new Map(
    (fields.availabilityOptions || []).map((v) => [keyOf(v), v.available]),
  );
  for (const option of fields.variantPrices || []) {
    const { color, size } = option;
    const key = keyOf(option);
    const units = color
      ? fields.variants?.[color]?.[size || "default"]
      : size
        ? fields.variants?.[size]
        : fields.stock;
    result.set(key, {
      price: option.customerUnitAmount,
      availability: flags.has(key) ? flags.get(key) : units,
      variant: Boolean(size || color),
    });
  }
  return result;
}

// Count a listing or option once even when a supplier toggles its status many
// times. Ignore audit copies caused only by new media or promotional metadata.
async function activity(events) {
  const groups = {
    published: new Set(),
    prices: new Set(),
    stock: new Set(),
    restocked: new Set(),
    soldOut: new Set(),
    variants: new Set(),
  };
  for await (const { listing, type, before, after } of events) {
    if (!listing) continue;
    const id = String(listing);
    if (type === "restocked" || type === "sold-out") {
      groups[type === "restocked" ? "restocked" : "soldOut"].add(id);
      groups.stock.add(id);
    }
    if (type === "variant-out") groups.stock.add(id);
    if (!after) continue;
    if (after.isActive === true && before?.isActive !== true)
      groups.published.add(id);
    if (!before || type !== "updated") continue;
    if (before.price !== after.price) groups.prices.add(id);
    if (before.stock !== after.stock) groups.stock.add(id);
    const previous = offers(before),
      current = offers(after);
    for (const key of new Set([...previous.keys(), ...current.keys()])) {
      const a = previous.get(key),
        b = current.get(key);
      const price = a && b && a.price !== b.price;
      const stock = a && b && a.availability !== b.availability;
      if (price) groups.prices.add(id);
      if (stock) groups.stock.add(id);
      if ((a || b).variant && (!a || !b || price || stock))
        groups.variants.add(id + key);
    }
  }
  return Object.fromEntries(
    Object.entries(groups).map(([name, set]) => [name, set.size]),
  );
}

async function automationReport(now, stats) {
  const { start, end } = reportPeriod(now);
  const window = { $gte: start, $lt: end };
  // Only read the fields needed for the delta. Never include raw audit entries
  // (supplier costs, URLs, SKUs or descriptions) in the report or email.
  const fields = [
    "isActive",
    "price",
    "stock",
    "variants",
    "variantPrices.color",
    "variantPrices.size",
    "variantPrices.customerUnitAmount",
    "availabilityOptions.color",
    "availabilityOptions.size",
    "availabilityOptions.available",
  ];
  const events = Audit.find({
    createdAt: window,
    listing: { $type: "objectId" },
    type: {
      $in: ["imported", "updated", "sold-out", "restocked", "variant-out"],
    },
  })
    .select([
      "listing",
      "type",
      ...fields.flatMap((k) => ["before." + k, "after." + k]),
    ])
    .lean()
    .cursor({ batchSize: 100 });
  const [changes, jobs, attention, connectionErrors] = await Promise.all([
    activity(events),
    Job.aggregate([
      { $match: { active: false, updatedAt: window } },
      {
        $group: {
          _id: null,
          repaired: { $sum: "$repaired" },
          failed: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $gt: ["$failed", 0] },
                    {
                      $in: [
                        "$status",
                        ["partial", "connection-required", "failed"],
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
    ]),
    Listing.countDocuments(attentionQuery),
    Connection.countDocuments({
      paused: { $ne: true },
      lastError: { $gt: "" },
    }),
  ]);
  const failed = jobs[0]?.failed || 0;
  const status = !stats.brands
    ? "No connected brands"
    : failed ||
        connectionErrors ||
        stats.stalledJobs ||
        stats.overdueBrands ||
        stats.expiredApprovals
      ? "Check connections"
      : attention ||
          stats.missingListing ||
          stats.invalidLiveData ||
          stats.brokenPhoto
        ? "Review products"
        : !stats.checked
          ? "No recent checks"
          : "Healthy";
  return {
    start,
    end,
    generated: new Date(now),
    status,
    brands: stats.brands,
    products: stats.products,
    ...changes,
    repaired: jobs[0]?.repaired || 0,
    failed,
    attention,
    connectionErrors,
  };
}

const labels = {
  brands: "Connected brands",
  products: "Products monitored",
  published: "Products published",
  prices: "Products repriced",
  stock: "Stock updates",
  restocked: "Products restocked",
  soldOut: "Products sold out",
  variants: "Listing variants updated",
  repaired: "Issues resolved",
  failed: "Failed or partial jobs",
  connectionErrors: "Connection errors",
  attention: "Products needing attention",
};
function reportText(report) {
  const time = (date) =>
    new Date(date).toLocaleString("en-IN", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Asia/Kolkata",
    });
  return [
    "GymDrobe daily automation report",
    time(report.start) + " to " + time(report.end) + " IST",
    report.status,
    ...Object.entries(labels).map(([k, title]) => title + " — " + report[k]),
    "Current checks at " + time(report.generated) + " IST",
    "https://www.gymdrobe.com/admin/brands/inventory",
  ].join("\n");
}
module.exports = {
  reportPeriod,
  automationReport,
  activity,
  attentionQuery,
  reportText,
};
