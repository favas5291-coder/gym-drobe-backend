"use strict";

const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const Order = require("../models/Order");
const { sellingPricePaise } = require("./marketing/rules");

const day = 86400000;
const policy = "shopping-insights-v1";
const weights = Object.freeze({
  discovery_opened: 0, category_selected: 1, brand_selected: 1, need_selected: 1,
  workout_selected: 1, refinement_applied: 2, refinement_removed: 0, search_submitted: 1, search_no_results:0, price_filter_selected:1,
  product_viewed: 3, wishlist_added: 4, cart_added: 6, checkout_started: 7,
});
const choices = {
  need_selected: ["starting-gym", "carry-gear", "stay-hydrated"],
  workout_selected: ["strength-training", "running"],
  refinement_applied: ["under-1000", "duffel", "compression", "700ml", "baggy"],
  refinement_removed: ["under-1000", "duffel", "compression", "700ml", "baggy"],
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const days = Number(process.env.SHOPPING_INSIGHTS_RETENTION_DAYS || 90);
const retention = Number.isInteger(days) && days >= 1 && days <= 365 ? days : 90;
const schema = fields => new mongoose.Schema(fields, { versionKey: false });
const consentSchema = schema({ _id: String, account: mongoose.Schema.Types.ObjectId, policy: String,
  decidedAt: Date, expiresAt: Date, lastEventAt: Date, revision: Number });
consentSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const eventSchema = schema({ subject: String, action: String, session: String, name: String,
  viewedPriceBand: String, budgetMin: Number, budgetMax: Number, product: mongoose.Schema.Types.ObjectId, category: String, brand: String, choice: String,
  receivedAt: Date, expiresAt: Date, policy: String, schemaVersion: Number });
eventSchema.index({ subject: 1, action: 1 }, { unique: true });
eventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
eventSchema.index({ subject: 1, receivedAt: -1 });
const Consent = mongoose.models.ShoppingInsightConsent || mongoose.model("ShoppingInsightConsent", consentSchema);
const Event = mongoose.models.ShoppingInsightEvent || mongoose.model("ShoppingInsightEvent", eventSchema);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
function subject(req) {
  const token = req.get("X-GymDrobe-Insights");
  if (!uuid.test(token || "")) throw fail("Reopen shopping preferences.", 403);
  return crypto.createHash("sha256").update(token).digest("hex");
}
function scope(req) { return { _id: subject(req), account: req.user?._id ?? null }; }
function enabled() { return process.env.SHOPPING_INSIGHTS_ENABLED === "true"; }
function active(req) { return { ...scope(req), policy, expiresAt: { $gt: new Date() } }; }

async function grant(req) {
  if (!enabled()) throw fail("Shopping insights are currently unavailable.", 503);
  if (req.body?.policy !== policy || Object.keys(req.body).length !== 1) throw fail("Review the current privacy choices.");
  const now = new Date();
  // A grant never refreshes the age of old events or transfers a guest profile to an account.
  const row = await Consent.findOneAndUpdate(scope(req), {
    $setOnInsert: { policy, decidedAt: now, revision: 1, expiresAt: new Date(+now + retention * day) },
  }, { upsert: true, returnDocument: 'after' }).lean();
  if (row.expiresAt <= now || row.policy !== policy) throw fail("Choose a new shopping session.", 409);
  return { policy, expiresAt: row.expiresAt, decidedAt: row.decidedAt };
}
async function erase(req) {
  const filter = scope(req);
  await mongoose.connection.transaction(async session => {
    const now = new Date();
    // A delayed grant for this bearer cannot undo a newer withdrawal.
    await Consent.updateOne(filter, { $set: { policy: "withdrawn", decidedAt: now,
      expiresAt: new Date(+now + retention * day) }, $inc: { revision: 1 },
      $unset: { lastEventAt: 1 } }, { upsert: true, session });
    await Event.deleteMany({ subject: filter._id }, { session });
  });
}
// When options span multiple bands the product ID alone cannot establish which
// price the shopper saw. Omit the inference in that case.
function viewedPriceBand(product) {
  const prices = product.variantPrices?.length
    ? product.variantPrices.map(row => row.customerUnitAmount)
    : [sellingPricePaise(product)];
  if (prices.some(price => !Number.isSafeInteger(price) || price <= 0)) return undefined;
  const bands = new Set(prices.map(price => price < 50000 ? "under-500" :
    price < 100000 ? "500-to-under-1000" : price < 250000 ? "1000-to-under-2500" : "2500-and-above"));
  return bands.size === 1 ? [...bands][0] : undefined;
}
async function record(req) {
  if (!enabled()) throw fail("Shopping insights are currently unavailable.", 503);
  const body = req.body || {};
  if (!Object.hasOwn(weights, body.name) || !uuid.test(body.action) || !uuid.test(body.session) ||
      Object.keys(body).some(k => !["action","name","session","product","choice",...(body.name === "price_filter_selected" ? ["min","max"] : [])].includes(k))) throw fail("Invalid shopping event.");
  if (body.name === "price_filter_selected") {
    const valid = amount => Number.isSafeInteger(amount) && amount >= 0 && amount <= 10000000;
    if (!valid(body.min) || (body.max !== undefined && (!valid(body.max) || body.max < body.min))) throw fail("Invalid selected price interval.");
  }
  if (choices[body.name] ? !choices[body.name].includes(body.choice) : body.choice !== undefined) throw fail("Invalid shopping choice.");
  const needsProduct = ["product_viewed","wishlist_added","cart_added","brand_selected","category_selected"].includes(body.name);
  if (needsProduct !== (body.product !== undefined) || (needsProduct && !mongoose.isObjectIdOrHexString(body.product))) throw fail("Invalid catalogue reference.");
  await mongoose.connection.transaction(async session => {
    const now = new Date();
    // Writes on this consent serialize with withdrawal. No delayed event can recreate a preference.
    const row = await Consent.findOneAndUpdate(active(req), { $inc: { revision: 1 }, $set: { lastEventAt: now } }, { session }).lean();
    if (!row) throw fail("Shopping analytics permission is required.", 403);
    const filter = { subject: row._id, action: body.action };
    if (await Event.exists(filter).session(session)) return;
    const product = needsProduct ? await Product.findOne({ _id: body.product, isActive:true }).select(body.name === "product_viewed" ? "_id category brand price discount variantPrices.customerUnitAmount" : "_id category brand").session(session).lean() : null;
    if (needsProduct && !product) throw fail("Unknown catalogue item.");
    await Event.create([{ ...filter, schemaVersion: 1, policy, name: body.name, session: body.session,
      viewedPriceBand: body.name === "product_viewed" ? viewedPriceBand(product) : undefined,
      choice: body.choice, budgetMin:body.min, budgetMax:body.max, product: product?._id, category: product?.category, brand: product?.brand,
      receivedAt: now, expiresAt: new Date(Math.min(+row.expiresAt, +now + retention * day)) }], { session });
  });
}
function ranked(field, condition) {
  return [{ $match:condition }, { $group: { _id:"$"+field, count:{ $sum:1 } } },
    { $sort:{count:-1,_id:1} }, { $limit:20 }];
}
// Only signed-in observed accounts can be matched to orders. Group accounts
// before reading order state so multiple consented devices cannot multiply revenue.
async function accountSegments(since, now) {
  const [report] = await Event.aggregate([
    { $match: { receivedAt:{$gte:since}, expiresAt:{$gt:now} } },
    { $group: {_id:"$subject",actions:{$addToSet:"$name"}} },
    { $lookup: {from:Consent.collection.name,localField:"_id",foreignField:"_id",
      pipeline:[{$match:{account:{$type:"objectId"},policy,expiresAt:{$gt:now}}},
        {$project:{account:1,decidedAt:1}}],as:"consent"} },
    { $unwind:"$consent" },
    { $group:{_id:"$consent.account",decidedAt:{$min:"$consent.decidedAt"},sets:{$push:"$actions"}} },
    { $set:{actions:{$reduce:{input:"$sets",initialValue:[],in:{$setUnion:["$$value","$$this"]}}}} },
    { $lookup:{from:Order.collection.name,let:{account:"$_id",start:{$max:[since,"$decidedAt"]}},pipeline:[
      {$match:{$expr:{$and:[{$eq:["$user","$$account"]},{$gte:["$createdAt","$$start"]}]}}},
      {$project:{status:1, reconciled:"$payment.amountsReconciled", currency:"$pricing.currency",
        method:"$payment.method", due:"$payment.amountDue", total:"$pricing.finalTotal", collected:"$payment.grossCollected", refunded:{$ifNull:["$payment.refundedAmount",0]}}},
      {$group:{_id:null,orders:{$sum:{$cond:[{$in:["$status",["confirmed","processing","shipped","out-for-delivery","delivered"]]},1,0]}},
        purchases:{$sum:{$cond:[{$and:[{$in:["$status",["confirmed","processing","shipped","out-for-delivery","delivered"]]},
          {$eq:["$reconciled",true]},{$eq:["$currency","INR"]},{$gt:["$total",0]},{$gte:["$collected","$total"]},{$eq:["$due",0]},{$eq:["$refunded",0]},
          {$or:[{$eq:["$status","delivered"]},{$in:["$method",["online","razorpay","prepaid"]]}]}]},1,0]}},
        cancelled:{$sum:{$cond:[{$eq:["$status","cancelled"]},1,0]}},
        collectedPaise:{$sum:{$cond:[{$and:[{$eq:["$reconciled",true]},{$eq:["$currency","INR"]},{$isNumber:"$collected"}]},
          {$round:[{$multiply:["$collected",100]},0]},0]}},
        refundedPaise:{$sum:{$cond:[{$and:[{$eq:["$reconciled",true]},{$eq:["$currency","INR"]},{$isNumber:"$collected"},{$isNumber:"$refunded"}]},
          {$round:[{$multiply:["$refunded",100]},0]},0]}}}}
    ],as:"financial"} },
    {$set:{finance:{$ifNull:[{$first:"$financial"},{orders:0,purchases:0,cancelled:0,collectedPaise:0,refundedPaise:0}]}}},
    {$group:{_id:null, observedAccounts:{$sum:1}, purchasers:{$sum:{$cond:[{$gt:["$finance.purchases",0]},1,0]}},
      ...Object.fromEntries([["viewWithoutOrder","product_viewed"],["cartWithoutOrder","cart_added"],
        ["checkoutWithoutOrder","checkout_started"],["wishlistWithoutOrder","wishlist_added"]].map(([key,name])=>
        [key,{$sum:{$cond:[{$and:[{$eq:["$finance.orders",0]},{$in:[name,"$actions"]}]},1,0]}}])),
      orders:{$sum:"$finance.orders"},cancelled:{$sum:"$finance.cancelled"},
      collectedPaise:{$sum:"$finance.collectedPaise"},refundedPaise:{$sum:"$finance.refundedPaise"}}},
    {$project:{_id:0}}
  ]).option({maxTimeMS:2500});
  return report || null;
}
async function overview(req) {
  const period = Number(req?.query?.days || 30);
  if (![7,30,90].includes(period)) throw fail("Choose 7, 30 or 90 days.");
  const now = new Date(), since = new Date(+now - period * day);
  const [rows] = await Event.aggregate([
    { $match: { expiresAt: { $gt: now }, receivedAt: { $gte:since } } },
    { $facet: {
      events: [{ $group: { _id: "$name", count: { $sum: 1 } } }, { $sort: { count: -1, _id:1 } }],
      visitors: [{ $group: { _id: "$subject" } }, { $count: "count" }],
      categories: ranked("category",{name:"product_viewed",category:{$type:"string",$ne:""}}),
      products: [...ranked("product",{name:"product_viewed"}), { $lookup: { from:Product.collection.name,
        localField:"_id",foreignField:"_id",pipeline:[{$project:{name:1}}],as:"item"} },
        {$project:{_id:1,count:1,label:{$first:"$item.name"}}}],
      viewedPriceBands: ranked("viewedPriceBand", {name:"product_viewed",viewedPriceBand:{$type:"string"}}),
      priceFilters: [{$match:{name:"price_filter_selected"}},{$group:{_id:{min:"$budgetMin",max:{$ifNull:["$budgetMax",null]}},count:{$sum:1}}},
        {$sort:{count:-1}},{$limit:20}],
      choices: ranked("choice",{name:{$in:["refinement_applied","need_selected","workout_selected"]}}),
      funnel: [{ $match:{name:{$in:["product_viewed","cart_added","checkout_started"]}} },
        {$group:{_id:{subject:"$subject",name:"$name"}}},{$group:{_id:"$_id.name",count:{$sum:1}}}],
      repeatedCategories: [{ $match:{name:"product_viewed",category:{$type:"string",$ne:""}} },
        {$group:{_id:{subject:"$subject",category:"$category"},sessions:{$addToSet:"$session"}}},
        {$match:{"sessions.1":{$exists:true}}},{$group:{_id:"$_id.category",count:{$sum:1}}},{$sort:{count:-1}},{$limit:20}],
    } },
  ]).option({ maxTimeMS: 2500 });
  return { ...rows, visitors: rows.visitors[0]?.count || 0, grantedSubjects:await Consent.countDocuments({policy,expiresAt:{$gt:now}}).maxTimeMS(1500), accounts:await accountSegments(since,now), period, retentionDays:retention };
}
function scores(events, now = new Date()) {
  const totals = new Map(), seen = new Set();
  for (const event of events) {
    const key = JSON.stringify([event.session,event.name,event.product,event.choice,event.category]);
    if (seen.has(key)) continue;
    seen.add(key);
    const label = event.choice || event.category;
    if (!label || !weights[event.name]) continue;
    const age = Math.max(0, +now - +event.receivedAt);
    totals.set(label, (totals.get(label) || 0) + weights[event.name] * Math.pow(0.5, age / (14 * day)));
  }
  return [...totals].sort((a,b) => b[1]-a[1]).slice(0,5).map(([label,value])=>({label,score:Math.round(value*100)/100}));
}
async function summary(req) {
  const row = await Consent.findOne(active(req)).lean();
  if (!row) throw fail("Shopping analytics permission is required.",403);
  const events = await Event.find({ subject:row._id, expiresAt:{$gt:new Date()} }).sort({receivedAt:-1}).limit(500).lean();
  return { interests:scores(events), lastMeaningfulActivity:row.lastEventAt || null,
    recentlyViewed:[...new Set(events.filter(e=>e.name==="product_viewed" && e.product).map(e=>String(e.product)))].slice(0,10),
    brands:[...new Set(events.map(e=>e.brand).filter(Boolean))].slice(0,10),
    viewedPriceBands:[...new Set(events.map(event=>event.viewedPriceBand).filter(Boolean))],
    selectedPriceFilters:events.filter(e=>e.name==="price_filter_selected").slice(0,5).map(e=>({min:e.budgetMin,max:e.budgetMax ?? null})),
    needs:[...new Set(events.filter(e=>e.name==="need_selected").map(e=>e.choice))].slice(0,5) };
}
module.exports = { policy, enabled, grant, record, erase, summary, overview, scores };
