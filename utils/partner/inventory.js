"use strict";
const {
  Connection,
  Listing,
  Audit,
  Job,
  Digest,
} = require("../../models/PartnerImport");
const { reportPeriod, automationReport, reportText } = require("./automationReport");
const day = 86400000;
const anchor = 21.5 * 3600000; // 03:00 Asia/Kolkata on the following calendar day
function nextRun(minutes, now = Date.now()) {
  if (!minutes) return null;
  return new Date(
    minutes === 1440
      ? Math.floor((now - anchor) / day) * day + anchor + day
      : now + minutes * 60000,
  );
}

// Existing explicit manual, paused, and shorter intervals are intentional.
async function migrate(now = Date.now()) {
  // Private initial imports only. Retry the missing catalogue representation
  // once after deploying the HTML reader. Do not retry permission denials.
  await Connection.collection.updateMany({
    platform:"shopify", awaitingPublication:true, importNew:true,
    interval:{$gt:0}, paused:{$ne:true}, discoveryVersion:{$ne:2},
    lastError:"No supported catalogue found. Connect an authorized feed.", lastSuccess:null
  },{$set:{discoveryVersion:2,nextRun:new Date(now)}});
  // Wake previously rejected import-only connections once on rollout.
  // Preserve manual schedules, paused brands and the publication gate.
  await Connection.collection.updateMany({
    platform:"shopify", awaitingPublication:true, importNew:true,
    interval:{$gt:0}, paused:{$ne:true}, discoveryVersion:{$exists:false},
    lastError:/^Partner robots policy excludes/, lastSuccess:null
  },{$set:{discoveryVersion:1,nextRun:new Date(now)}});
  await Connection.collection.updateMany(
    {
      syncStock: true,
      paused: { $ne: true },
      lastSuccess: { $type: "date" },
      scheduleVersion: { $ne: 1 },
      $or: [{ interval: 1440 }, { interval: { $exists: false } }],
    },
    [
      {
        $set: {
          scheduleVersion: 1,
          interval: 1440,
          feedEtag: null,
          nextRun: {
            $min: [
              { $ifNull: ["$nextRun", nextRun(1440, now)] },
              nextRun(1440, now),
            ],
          },
        },
      },
    ],
  );
}
function snapshot(fields, previous = {}, now = new Date()) {
  const options = fields.variantPrices.map(({ size = "", color = "" }) => {
    const count = color
      ? fields.variants[color][size || "default"]
      : size
        ? fields.variants[size]
        : fields.stock;
    return { size, color, count };
  });
  const sold = options.filter((v) => v.count === 0);
  const state = !fields.stock ? "out" : sold.length ? "partial" : "in";
  const old = new Map(
    (previous.options || []).map((v) => [
      JSON.stringify([v.size, v.color]),
      v.count,
    ]),
  );
  const changes = [];
  for (const v of options) {
    const before = old.get(JSON.stringify([v.size, v.color]));
    if (before != null && (before === 0) !== (v.count === 0))
      changes.push({ ...v, before });
  }
  const restocked =
    changes.some((v) => v.count > 0) ||
    (previous.state === "out" && state !== "out");
  return {
    changes,
    restocked,
    inventory: {
      state,
      options,
      sold: sold.length,
      previous: state !== previous.state ? previous.state : previous.previous,
      changedAt: state !== previous.state ? now : previous.changedAt,
      soldAt:
        state === "out" && previous.state !== "out" ? now : previous.soldAt,
      restockedAt: restocked ? now : previous.restockedAt,
    },
  };
}

// Catalogue-only offers can confirm "sold out" without ever supplying a count.
function availabilityOnly(raw, previous = {}, now = new Date()) {
  const offers = Array.isArray(raw.variants) ? raw.variants : [raw];
  if (!offers.length || offers.length > 2500) return;
  const options = offers.map((v) => {
    const restriction = require("./deferredStock").restriction(v || {});
    const sold = v?.availability === false || v?.availability === "out_of_stock" ||
      v?.stock === 0 || v?.stock === "0";
    const deliverable = v?.deliveryAvailable !== false && raw.deliveryAvailable !== false &&
      !v?.discontinued && !v?.publicationRestricted && !raw.discontinued && !raw.publicationRestricted;
    return {
      ...(restriction ? { restriction } : {}),
      id: String(v?.id ?? v?.sku ?? JSON.stringify([v?.size, v?.color])).slice(
        0,
        250,
      ),
      available: deliverable && !restriction && !sold && v?.availability === true,
      size: String(v?.size || "").slice(0, 50),
      color: String(v?.color || "").slice(0, 80),
      count: !restriction && sold ? 0 : null,
    };
  });
  const sold = options.filter((o) => o.count === 0).length;
  const known = options.every((o) => o.count === 0 || o.available);
  const state = !known
    ? "unknown"
    : sold === options.length
      ? "out"
      : sold
        ? "partial"
        : "in";
  const prior = new Map((previous.options || []).map((v) => [v.id, v]));
  const changes = options.filter((o) => {
    const before = prior.get(o.id);
    return (
      before &&
      ((before.count === 0 && o.available && o.count !== 0) ||
        (before.available && before.count !== 0 && o.count === 0))
    );
  });
  const restock = changes.some((o) => o.count !== 0);
  return {
    state,
    options,
    sold,
    changes,
    restock,
    quantityUnknown: true,
    changedAt: state !== previous.state ? now : previous.changedAt,
    previous: state !== previous.state ? previous.state : previous.previous,
    soldAt: state === "out" && previous.state !== "out" ? now : previous.soldAt,
    restockedAt: restock ? now : previous.restockedAt,
  };
}
async function summary(now = Date.now()) {
  const since = new Date(now - day);
  const [brands, counts, failed, events, checked] = await Promise.all([
    Connection.countDocuments(),
    Listing.aggregate([
      {
        $group: {
          _id: {
            $cond: [
              "$discontinued",
              "discontinued",
              { $ifNull: ["$inventory.state", "unknown"] },
            ],
          },
          count: { $sum: 1 },
          sold: { $sum: "$inventory.sold" },
          restocked: {
            $sum: {
              $cond: [{ $gte: ["$inventory.restockedAt", since] }, 1, 0],
            },
          },
          errors: {
            $sum: { $cond: [{ $gt: ["$verificationError", ""] }, 1, 0] },
          },
        },
      },
    ]),
    Job.countDocuments({
      updatedAt: { $gte: since },
      $or: [
        { failed: { $gt: 0 } },
        { status: { $in: ["partial", "connection-required"] } },
        { active: true, scanError: { $gt: "" } },
      ],
    }),
    Audit.countDocuments({ type: "sold-out", createdAt: { $gte: since } }),
    Connection.countDocuments({ lastStockSync: { $gte: since } }),
  ]);
  const totals = {
    brands,
    checked,
    products: 0,
    in: 0,
    out: 0,
    partial: 0,
    unknown: 0,
    discontinued: 0,
    sold: 0,
    restocked: 0,
    errors: 0,
    failed,
    newlyOut: events,
  };
  for (const c of counts) {
    totals[c._id] = c.count;
    totals.products += c.count;
    for (const k of ["sold", "restocked", "errors"]) totals[k] += c[k];
  }
  return totals;
}
async function digest(
  now = Date.now(),
  send = require("../sendEmail").sendEmail,
) {
  const { key } = reportPeriod(now);
  const prior = await Digest.findById(key).select("_id stats.automation.generated").lean();
  if (prior?.stats?.automation?.generated) return;
  const stats = { ...await summary(now), ...await require("./health").health(now) };
  stats.automation = await automationReport(now, stats);
  // Upgrade today's legacy record in place without resending an existing alert.
  if (prior) {
    await Digest.updateOne({ _id: key, "stats.automation": { $exists: false } },
      { $set: { "stats.automation": stats.automation } });
    return;
  }
  const to = process.env.INVENTORY_REPORT_EMAIL?.trim();
  try {
    await Digest.create({
      _id: key,
      stats,
      status: to ? "sending" : "unconfigured",
    });
  } catch (e) {
    if (e.code === 11000) return;
    throw e;
  }
  if (!to) return;
  let status = "sent";
  try {
    await send({
      to,
      subject: "GymDrobe Daily Automation Report · " + key,
      text: reportText(stats.automation),
    });
  } catch {
    status = "delivery unconfirmed";
  }
  await Digest.updateOne({ _id: key }, { $set: { status } });
}
module.exports = {
  availabilityOnly,
  nextRun,
  migrate,
  snapshot,
  summary,
  digest,
};

// Anchor subdaily jobs to scan start. Avoid catch-up loops on slow feeds.
module.exports.afterScan = function (minutes, started, now = Date.now()) {
  if (!minutes || minutes === 1440 || !started) return nextRun(minutes, now);
  return new Date(Math.min(+nextRun(1440, now), Math.max(now + 30000, +new Date(started) + minutes * 60000)));
};

// A long first scan would otherwise leave only 30 seconds for review
// before the next private scan locks publication for another whole run.
// A publication click triggers a fresh check independently of this timer.
module.exports.afterCatalogue = function(source, job, now = Date.now()) {
  const minutes=source.interval;
  if(source.awaitingPublication && job.discoveryMethod==="sitemap" &&
      minutes>0 && minutes<30 && now-Number(job.createdAt)>=minutes*60000)
    return module.exports.afterScan(30,new Date(now),now);
  return module.exports.afterScan(minutes,job.createdAt,now);
};
