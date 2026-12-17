"use strict";
const {randomUUID} = require("node:crypto");
const {Preference, Message, Watch, Dispatch, Device} = require("../../models/Communication");
const {Lease} = require("../../models/Operations");
const Order = require("../../models/Order");
const Guest = require("../../models/GuestCheckoutSession");
const User = require("../../models/User");
const {orderEvents, allowed, nextSend, translate} = require("./policy");
const {snapshot, products} = require("./catalogue");
const push = require("./push");
const native = require("./native");

const DAY = 86400000, ID = "communications";
const leaseMs = 90000;
const query = "user guestSession metadata.demo createdAt updatedAt status delivery.deliveredAt " +
  "payment.method payment.status payment.paidAt payment.verifiedAt payment.failedAt " +
  "payment.advancePaidAt payment.balanceCollectedAt returnRequest.status returnRequest.id " +
  "returnRequest.approvedAt returnRequest.completedAt returnRequest.rejectedAt returnRequest.requestedAt " +
  "tracking.exception.type tracking.exception.updatedAt cancellation.cancelledAt refund.status " +
  "refund.requestedAt refund.refundedAt";
function buyer(owner) {
  const [kind,id] = owner.split(":");
  return kind === "u" ? {user:id} : {guestSession:id};
}
async function canReach(owner,now,topic) {
  const [kind,id] = owner.split(":");
  return kind === "u" ? User.exists({_id:id,isActive:true,...(topic === "founder" && {role:"admin"})}) : Guest.exists({_id:id,expiresAt:{$gt:now}});
}
async function record(e,p,now) {
  if (!allowed(p,e.topic,e.at)) return;
  const event = push.hash(e.key);
  // The immutable fingerprint and per-device keys survive retries, lease
  // failover and deleted messages. A partial write can finish on replay.
  const m = await Message.findOneAndUpdate({event},{$setOnInsert:{
    owner:e.owner,topic:e.topic,code:e.code,url:e.url,createdAt:now,
    read:false,deleted:false,expires:new Date(+now + 90*DAY),
  }},{upsert:true,new:true}).lean();
  if (m.deleted || m.read || !allowed(p,"push",e.at) || !push.config() || +now-+m.createdAt > DAY) return;
  const devices = await Device.find({owner:e.owner,createdAt:{$lte:e.at},expires:{$gt:now}})
    .select("_id").limit(8).lean();
  if (!devices.length) return;
  await Dispatch.bulkWrite(devices.map(d => ({updateOne:{
    filter:{_id:push.hash(event + ":" + d._id)},upsert:true,
    update:{$setOnInsert:{owner:e.owner,topic:e.topic,device:d._id,message:m._id,
      status:"queued",due:nextSend(p,now),tries:0,expires:new Date(+now+7*DAY)}},
  }})));
}
async function scanOrders(lease,now,renew) {
  // Scan only committed, non-demo transitions. Small overlap tolerates
  // transaction commit lag. Never fan out historical orders on first boot.
  const through = new Date(+now-1000);
  const from = new Date(Math.max(+(lease.watermark || now)-60000,+now-DAY));
  const cursor = Order.find({"metadata.demo":false,updatedAt:{$gte:from,$lte:through}})
    .select(query).sort({updatedAt:1}).lean().cursor({batchSize:100});
  let batch = [];
  async function consume() {
    const events = batch.flatMap(orderEvents);
    const owners = [...new Set(events.map(e => e.owner))];
    const prefs = await Preference.find({_id:{$in:owners}}).select("-changes -productIds").lean();
    const byId = new Map(prefs.map(p => [p._id,p]));
    for (const event of events) {
      await record(event,byId.get(event.owner),now);
      if (event.owner.startsWith("u:")) await native.enqueue(event,now);
    }
    batch = [];
    await renew();
  }
  try {
    for await (const row of cursor) {
      batch.push(row);
      if (batch.length >= 100) await consume();
    }
    if (batch.length) await consume();
  } finally { await cursor.close(); }
  return through;
}
async function promotion(p,event,now) {
  if (!await require("../operations/automation").maySend(event.at) || !allowed(p,event.topic,event.at) || +nextSend(p,now) !== +now) return;
  const reserved = await Preference.findOneAndUpdate({_id:p._id,revision:p.revision,
    [event.topic]:true, $or:[{lastPromotion:{$exists:false}},{lastPromotion:{$lte:new Date(+now-DAY)}}]},
    {$set:{lastPromotion:now}},{new:true}).lean();
  if (reserved) await record(event,reserved,now);
}
async function checkWatches(now) {
  const watches = await Watch.find({due:{$lte:now},expires:{$gt:now}}).sort({due:1}).limit(100).lean();
  if (!watches.length) return;
  const rows = await products([...new Set(watches.map(w => w.productId))]);
  const byId = new Map(rows.map(x => [String(x._id),x]));
  const prefs = await Preference.find({_id:{$in:watches.map(w => w.owner)}}).select("-changes -productIds").lean();
  const byOwner = new Map(prefs.map(x => [x._id,x]));
  const updates = [];
  for (const w of watches) {
    const p = byOwner.get(w.owner);
    const filter = {_id:w._id,createdAt:w.createdAt,due:w.due};
    if (!allowed(p,w.topic,w.createdAt)) {
      updates.push({deleteOne:{filter}});
      continue;
    }
    const afterQuiet = nextSend(p,now);
    const next = {due:new Date(Math.max(+afterQuiet,+now+300000))};
    if (+afterQuiet === +now) {
      const current = snapshot(byId.get(w.productId),w,now);
      if (current) {
        const drop = current.price && w.price && current.price < w.price;
        if (current.available && (w.topic === "stock" ? !w.available : drop)) {
          await promotion(p,{owner:w.owner,topic:w.topic,code:w.topic==="stock"?"restocked":"reduced",
            url:"/product/"+w.productId,at:now,key:w._id+":"+w.due.getTime()},now);
        }
        Object.assign(next,current);
      }
    }
    updates.push({updateOne:{filter,update:{$set:next}}});
  }
  await Watch.bulkWrite(updates);
}
// The detailed digest remains on the protected operations route. One redacted
// notice per minute per opted-in administrator bounds bursts of new cases.
async function founderUpdates(now, since) {
  if (process.env.PARTNER_IMPORT_ENABLED !== "true") return;
  const admins = await User.find({role:"admin",isActive:true}).select("_id").lean();
  if (!admins.length) return;
  const recipients = await Preference.find({founder:true,_id:{$in:admins.map(a=>"u:"+a._id)}})
    .select("-changes -productIds").lean();
  if (!recipients.length) return;
  const { Message: Business } = require("../../models/FounderInbox");
  const from = new Date(Math.max(+(since || now) - 120000, +now - DAY));
  const records = await Business.find({ recordedAt:{$gte:from,$lte:now} })
    .sort({recordedAt:-1}).select("recordedAt at").limit(100).lean();
  const slots = new Set();
  for (const row of records) {
    const slot = Math.floor(+row.recordedAt/60000);
    if (slots.has(slot)) continue;
    slots.add(slot);
    for (const pref of recipients)
      await record({topic:"founder",code:"business",owner:pref._id,at:row.recordedAt,
        key:pref._id+":founder:"+slot,url:"/admin/operations"},pref,now);
  }
}

async function checkBags(now) {
  const rows = await Preference.find({cart:true, cartDue:{$lte:now}}).sort({cartDue:1}).limit(20).lean();
  for (const p of rows) {
    const filter = {_id:p._id,cartUpdated:p.cartUpdated,cart:true};
    const later = nextSend(p,now);
    if (+later > +now) {
      await Preference.updateOne(filter,{$set:{cartDue:later}});
      continue;
    }
    if (+now-+p.cartUpdated < DAY && p.productIds?.length && !await Order.exists({...buyer(p._id),
      createdAt:{$gte:p.cartUpdated},"metadata.demo":false})) {
      const items = await products(p.productIds);
      if (items.some(item=> snapshot(item,{},now)?.available) && await Preference.exists(filter))
        await promotion(p,{owner:p._id,topic:"cart",code:"reminder",url:"/cart",at:p.cartUpdated,
          key:p._id+":cart:"+p.cartUpdated.getTime()},now);
    }
    await Preference.updateOne(filter,{$unset:{cartDue:1,cartUpdated:1,productIds:1}});
  }
}
async function deliver(now,cfg) {
  // Only retry explicit provider throttling. A crash after handoff or a
  // timeout is an unknown outcome and must never trigger a blind resend.
  const token = randomUUID();
  const d = await Dispatch.findOneAndUpdate({status:"queued",due:{$lte:now}},{
    $set:{token,status:"sending",due:new Date(+now+120000)},$inc:{tries:1}},
    {sort:{due:1},new:true}).lean();
  if (!d) return false;
  const finish = (status,due=now) => Dispatch.updateOne({_id:d._id,status:"sending",token},{$set:{status,due}});
  const [p,m,device] = await Promise.all([
    Preference.findById(d.owner).select("-changes -productIds").lean(),
    Message.findOne({_id:d.message,owner:d.owner,deleted:false,read:false}).lean(),
    Device.findOne({_id:d.device,owner:d.owner,expires:{$gt:now}}).lean(),
  ]);
  if (!m || !device ||
      (["stock","cart","price"].includes(d.topic) && !await require("../operations/automation").maySend(m.createdAt)) || +device.createdAt > +m.createdAt || +now - +m.createdAt > DAY ||
      !allowed(p,d.topic,m.createdAt) || !allowed(p,"push",m.createdAt) || !await canReach(d.owner,now,d.topic)) {
    await finish("suppressed");
    return true;
  }
  const next = nextSend(p,now);
  if (+next > +now) { await finish("queued",next); return true; }
  let status;
  try {
    status = await push.send(device,{title:"GymDrobe",body:translate("private",p.language),
      url:"/notifications",tag:d._id.slice(0,24)},cfg);
  } catch {
    await finish("unknown");
    return true;
  }
  if (status === 404 || status === 410) {
    await Device.deleteOne({_id:device._id,owner:d.owner,createdAt:device.createdAt});
    await finish("expired");
  } else if (status === 429 && d.tries < 4)
    await finish("queued",new Date(+now + 60000 * 2**d.tries));
  else await finish(status >= 200 && status < 300 ? "accepted" : "failed");
  return true;
}
async function tick(now = new Date()) {
  const token = randomUUID();
  let lease;
  try {
    lease = await Lease.findOneAndUpdate({_id:ID,$or:[{until:{$lte:now}},{until:{$exists:false}}]},
      {$set:{token,heartbeat:now,until:new Date(+now+leaseMs)}},{upsert:true,new:true}).lean();
  } catch (e) { if (e.code === 11000) return false; throw e; }
  const own = {_id:ID,token};
  const renew = async () => {
    const result = await Lease.updateOne(own,{$set:{heartbeat:new Date(),until:new Date(Date.now()+leaseMs)}});
    if (!result.matchedCount) throw Error("Communications lease replaced");
  };
  try {
    const watermark = await scanOrders(lease,now,renew);
    await founderUpdates(now, lease.watermark);
    await Lease.updateOne(own,{$set:{watermark}});
    if (await require("../operations/automation").maySend()) {
      await checkWatches(now);
      await checkBags(now);
    }
    await Dispatch.updateMany({status:"sending",due:{$lte:now}},{$set:{status:"unknown"}});
    const cfg = push.config();
    for (let i=0; cfg && i < 20; i++) {
      if (i%5 === 0) await renew();
      if (!await deliver(new Date(),cfg)) break;
    }
    await renew();
    await native.drain(new Date());
    const done = new Date();
    await Lease.updateOne(own,{$set:{until:done,heartbeat:done,lastWork:done}});
    return true;
  } catch (e) {
    await Lease.updateOne(own,{$set:{errorAt:new Date(),until:new Date()}});
    throw e;
  }
}
async function health() {
  const [pending,failed,row] = await Promise.all([
    Dispatch.countDocuments({status:{$in:["queued","sending"]}}),
    Dispatch.countDocuments({status:{$in:["failed","unknown"]}}),
    Lease.findById(ID).lean(),
  ]);
  return {pending,failed,lastSuccessAt:row?.lastWork || null,pushReady:!!push.config()};
}
function start() {
  let done = false,timer,pending;
  function schedule(delay) {
    timer = setTimeout(() => {
      pending = tick().catch(() => console.warn("Customer message check deferred"))
        .finally(() => { if (!done) schedule(20000); });
    },delay);
    timer.unref();
  }
  console.info("Customer notification channels", {
    inbox: true, webPushReady: Boolean(push.config()), nativeReady: Boolean(native.available()),
  });
  schedule(3000);
  return async () => { done = true; clearTimeout(timer); await pending; };
}
module.exports = {tick,start,health};
