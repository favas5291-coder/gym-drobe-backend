"use strict";
const express = require("express");
const { customerAccess } = require("../middleware/customerAccess");
const { Preference, Device, Watch, Message, Dispatch } = require("../models/Communication");
const { publicMessage, invalid, patch, view } = require("../utils/communications/policy");
const { watchInput, productId, products, snapshot } = require("../utils/communications/catalogue");
const push = require("../utils/communications/push");

const router = express.Router();
const DAY = 86400000;
const limited = new Map();
router.use((req,res,next) => {
  res.set("Cache-Control","private, no-store");
  const now = Date.now();
  if (limited.size >= 10000)
    for (const [ip, bucket] of limited) if (bucket.until <= now) limited.delete(ip);
  let current = limited.get(req.ip);
  if (!current || current.until <= now) {
    if (!current && limited.size >= 10000) return res.sendStatus(429);
    current = {until: now+60000, requests: 0};
    limited.set(req.ip, current);
  }
  if (++current.requests > 120) return res.sendStatus(429);
  next();
},customerAccess);

const route = handler => async (req,res) => {
  const owner = req.user?._id ? "u:" + req.user._id : "g:" + req.guestSession._id;
  try {
    const result = await handler(req,owner,new Date());
    res.json({success:true,...result});
  } catch (e) {
    res.status(e.publicStatus || (e.code === 11000 ? 409 : 503)).json({
      success:false, message:e.publicStatus ? e.message : "Refresh notifications and try again.",
    });
  }
};
router.get("/",route(async (req,owner,now) => {
  const before = req.query.before;
  if (before !== undefined && !productId(before)) throw invalid();
  const founder = req.user?.role === "admin";
  const base = {owner,deleted:false,expires:{$gt:now},...(!founder && {topic:{$ne:"founder"}})};
  const [pref,unread] = await Promise.all([
    Preference.findById(owner).select("-changes -productIds").lean(),
    Message.countDocuments({...base,read:false}),
  ]);
  const cfg = push.config();
  const preferences = view(pref);
  const result = {preferences,unread,channels:{founder,inApp:true,push:!!cfg,publicKey:cfg?.publicKey || "",
    email:false,whatsapp:false,sms:false}};
  if (req.query.summary === "1") return result;
  const [rows,watches] = await Promise.all([
    Message.find(before ? {...base,_id:{$lt:before}} : base).sort({_id:-1}).limit(26).lean(),
    Watch.find({owner,expires:{$gt:now}}).select("-_id topic productId colour size").limit(50).lean(),
  ]);
  return {...result, items:rows.slice(0,25).map(row => publicMessage(row,preferences.language)),
    next:rows.length > 25 ? String(rows[24]._id) : null,
    watches:watches.map(w => ({...w,enabled:true}))};
}));
router.patch("/preferences",route(async (req,owner,now) => {
  const old = await Preference.findById(owner).select("-changes -productIds").lean();
  if (req.body?.founder === true && req.user?.role !== "admin")
    throw invalid("Administrator access required.",403);
  const values = patch(req.body,old,now,!!push.config());
  if (!req.user?._id) values.expires = req.guestSession.expiresAt;
  const saved = await Preference.findOneAndUpdate({_id:owner,revision:old?.revision || 0},{
    $set:values,$inc:{revision:1},
    $push:{changes:{$each:[{at:now,version:1,choices:{...req.body}}],$slice:-100}},
    ...(values.cart === false ? {$unset:{productIds:1,cartDue:1,cartUpdated:1}} : {}),
  }, {upsert:!old,new:true}).lean();
  if (!saved) throw invalid("Your preferences changed on another device. Refresh to continue.",409);
  if (values.push === false) await Device.deleteMany({owner});
  const disabled = Object.keys(values).filter(k => values[k] === false);
  if (disabled.length) {
    await Watch.deleteMany({owner,topic:{$in:disabled}});
    await Dispatch.updateMany({owner,status:"queued",...(disabled.includes("push") ?
      {} : {topic:{$in:disabled}})},{$set:{status:"suppressed"}});
  }
  return {preferences:view(saved)};
}));
router.post("/read",route(async (req,owner) => {
  const {all,id} = req.body || {};
  if (all !== true && !productId(id)) throw invalid();
  await Message.updateMany({owner,deleted:false,read:false,...(all===true ? {} : {_id:id})},
    {$set:{read:true}});
}));
router.delete("/devices",route(async (req,owner) => {
  const endpoint = req.body?.endpoint;
  if (typeof endpoint !== "string" || !endpoint || endpoint.length > 2048) throw invalid();
  await Device.deleteOne({_id:push.hash(endpoint),owner});
}));
router.post("/devices",route(async (req,owner,now) => {
  const cfg = push.config();
  if (!cfg || !await Preference.exists({_id:owner,push:true})) throw invalid("Enable push first.",409);
  const sub = push.validate(req.body?.subscription);
  const id = push.hash(sub.endpoint);
  if (await Device.countDocuments({owner,_id:{$ne:id}}) >= 8) throw invalid("Device limit reached.");
  const expires = new Date(Math.min(+now+90*DAY,req.user?._id ? Infinity : +req.guestSession.expiresAt));
  await Device.updateOne({_id:id},{$set:{owner,encrypted:push.seal(sub,owner,cfg.secret),createdAt:now,expires}},
    {upsert:true});
}));
router.post("/watch",route(async (req,owner,now) => {
  const w = watchInput(req.body);
  const _id = push.hash(JSON.stringify([owner,w]));
  if (!req.body.enabled) {
    await Watch.deleteOne({_id,owner});
    return;
  }
  if (!await Preference.exists({_id:owner,[w.topic]:true})) throw invalid("Enable this topic first.",409);
  if (await Watch.countDocuments({owner,_id:{$ne:_id}}) >= 50) throw invalid("Watch limit reached.");
  const [product] = await products([w.productId]);
  if (!product || (w.size && !product.sizes?.includes(w.size)) ||
      (w.colour && !product.colors?.includes(w.colour))) throw invalid("Product option unavailable.",404);
  const baseline = snapshot(product,w,now) || {available:false,price:null};
  await Watch.updateOne({_id,owner},{$setOnInsert:{...w,...baseline,
    createdAt:now,due:new Date(+now+300000),expires:new Date(+now+90*DAY)}},{upsert:true});
}));
router.post("/cart",route(async (req,owner,now) => {
  const ids = req.body?.productIds;
  if (!Array.isArray(ids) || ids.length > 50 || !ids.every(productId)) throw invalid();
  await Preference.updateOne({_id:owner,cart:true}, ids.length ?
    {$set:{productIds:[...new Set(ids)],cartUpdated:now,cartDue:new Date(+now+3600000)}} :
    {$unset:{productIds:1,cartUpdated:1,cartDue:1}});
}));
router.delete("/:id",route(async (req,owner) => {
  if (!productId(req.params.id)) throw invalid();
  // Keep the event fingerprint until expiry so replay cannot recreate it.
  await Message.updateOne({_id:req.params.id,owner},{$set:{deleted:true,read:true},$unset:{url:1}});
}));
module.exports = router;
