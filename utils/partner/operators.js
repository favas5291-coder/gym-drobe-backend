"use strict";

const { Operator, Listing, Connection } = require("../../models/PartnerImport");
const { activeJobs, delayReason } = require("./refreshHealth");
const Product = require("../../models/Product");

const last = new Map();
async function pulse(name, worked = false, error = false) {
  const now = new Date();
  const previous = last.get(name);
  if (!error && !worked && previous && now - previous < 20000) return;
  await Operator.updateOne({ _id: name }, { $set: {
    heartbeat: now, ...(worked ? { lastWork: now } : {}),
    ...(error ? { errorAt: now } : { recoveredAt: now }),
  } }, { upsert: true });
  last.set(name, error ? null : now);
}

function state(role, operator, brands, jobs, now) {
  const stock = role === "inventory";
  const enabled = brands.filter(b => !b.paused && b.interval && (stock ? b.syncStock : b.syncPrice));
  const successful = enabled.map(b => b[stock ? "lastStockSync" : "lastPriceSync"]).filter(Boolean);
  const delays = {};
  let delayed = 0;
  for (const b of enabled) {
    const checked = b[stock ? "lastStockSync" : "lastPriceSync"] || b.createdAt;
    const overdue = (b.nextRun && now - b.nextRun > 90000) ||
      (checked && now - checked > b.interval * 60000 + 120000);
    const reason = delayReason(b, jobs.get(String(b._id)), overdue, now);
    if (!reason) continue;
    delays[reason] = (delays[reason] || 0) + 1;
    delayed++;
  }
  let status = "Active";
  if (!enabled.length) status = "Off";
  else if (!operator?.heartbeat || now - operator.heartbeat > 90000) status = "No recent signal";
  else if (operator.errorAt && (!operator.recoveredAt || operator.errorAt > operator.recoveredAt)) status = "Retrying";
  else if (delayed) status = "Delayed";
  else if (successful.length < enabled.length) status = "Checking";
  return { status, brands: enabled.length, delayed, delays,
    heartbeat: operator?.heartbeat || null, lastWork: operator?.lastWork || null,
    lastCheck: successful.length ? new Date(Math.max(...successful)) : null };
}

async function overview(now = Date.now()) {
  const sum = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });
  const since = new Date(Math.floor((now + 19800000) / 86400000) * 86400000 - 19800000);
  const [operators, brands, jobs, totals] = await Promise.all([
    Operator.find().lean(),
    Connection.find().select("paused interval syncPrice syncStock createdAt awaitingPublication lastStockSync lastPriceSync nextRun failures lastError").lean(),
    activeJobs(),
    Listing.aggregate([
      { $lookup: { from: Product.collection.name, localField:"product", foreignField:"_id", as:"items",
        pipeline:[{$project:{ partnerListing:1, partnerArchived:1, isActive:1, catalogueOnly:1, "previewStatus.retailUntil":1, "previewStatus.estimateUntil":1, stockStatus:1, offerUntil:1, price:1 }}] } },
      { $set: { p: { $arrayElemAt: ["$items",0] } } },
      { $set: {
        linked: { $and: [{$eq:["$p.partnerListing","$_id"]},{$ne:["$p.partnerArchived",true]}] },
        state: { $cond: ["$discontinued", "discontinued", { $ifNull:["$inventory.state","unknown"] }] },
      } },
      { $set: { live: { $and: ["$linked","$p.isActive",{$ne:["$p.catalogueOnly",true]}] } } },
      { $group: {
        _id:null, products:{$sum:1}, variants:{$sum:{$size:{$ifNull:["$source.variants",[]]}}},
        available:sum({$eq:["$state","in"]}), partial:sum({$eq:["$state","partial"]}),
        sold:sum({$eq:["$state","out"]}), unknown:sum({$eq:["$state","unknown"]}),
        discontinued:sum("$discontinued"), restocked:sum({$gte:["$inventory.restockedAt",since]}),
        visible:sum({$or:["$live",{$and:["$linked","$p.catalogueOnly",{$eq:["$p.isActive",false]}]}]}),
        displayOnly:sum({$and:["$linked","$p.catalogueOnly",{$gt:["$p.previewStatus.retailUntil",now]}]}),
        estimated:sum({$and:["$linked","$p.catalogueOnly",{$gt:["$p.previewStatus.estimateUntil",now]}]}),
        pageMatches:{$sum:{$cond:[{$gt:["$source.pageMrp.expires",now]},
          {$size:{$ifNull:["$source.pageMrp.matches",[]]}},0]}},
        priceConflicts:sum({$gt:[{$size:{$ifNull:["$source.pageMrp.conflicts",[]]}},0]}),
        finalPrices:sum({$and:["$live",{$gt:["$p.price",0]}]}),
        purchasable:sum({$and:["$live",{$in:["$p.stockStatus",["in-stock","low-stock"]]},{$gt:["$p.price",0]}]}),
        offers:sum({$and:["$live",{$gt:["$p.offerUntil",now]}]}),
        awaiting:sum({$and:["$linked","$p.catalogueOnly"]}),
        priced:sum({$and:[{$gt:["$p.price",0]},{$gt:[{$size:{$ifNull:["$pricingDetails",[]]}},0]}]}),
        missingMRP:sum("$mrpMissing"),
        pricingIssues:sum({$or:["$applied.marginRisk","$baseline.price.unusual",{$regexMatch:{input:{$ifNull:["$problem",""]},regex:"price|MRP|margin",options:"i"}}]}),
        stockSignals:sum("$baseline.stock.unusual"),
      } },
      { $project:{_id:0} },
    ]),
  ]);
  const role = name => state(name, operators.find(o=>o._id===name), brands, jobs, now);
  return { inventory:role("inventory"), pricing:role("pricing"), counts:totals[0] || {}, asOf:new Date(now) };
}
module.exports = { pulse, overview, state };
