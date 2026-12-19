"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { sanitize,Draft,handlers } = require("../routes/assistedCheckout");
const { Connection,Listing,Job } = require("../models/PartnerImport");
const recovery = require("../utils/operations/scheduleRecovery");
const automation = require("../utils/operations/automation");
const id = () => new mongoose.Types.ObjectId();
const actor = id(), product = String(id());
const body = { authorized:true,pincode:"673001",deliveryMethod:"standard",paymentMethod:"razorpay",
  items:[{id:product,quantity:1,price:1,selectedColor:"Red",selectedSize:"M"}] };
test("draft cannot inject prices, kit snapshots or contact details",()=>{
  const draft = sanitize({...body,address:"test"});
  assert.equal(draft.address,undefined);
  assert.equal(draft.items[0].price,undefined);
  assert.throws(()=>sanitize({...body,items:[{id:product,quantity:-1}]}));
  assert.throws(()=>sanitize({...body,pincode:"000000"}));
});
const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("assisted checkout and missing schedules survive competing requests", {skip:!port},async t=>{
  assert.match(port,/^\d{4,5}$/);
  await mongoose.connect("mongodb://127.0.0.1:"+port+"/restore_"+id()+"?replicaSet=rs0&directConnection=true");
  t.after(async()=>{await mongoose.connection.dropDatabase();await mongoose.disconnect();});
  let price=100;
  const api = handlers(async ()=>({quote:{inventoryReserved:false,deliveryReview:{available:true},
    items:[{product,quantity:1,price}],pricing:{finalTotal:price}}}),()=>true);
  const res={status(){return this},json(data){return data}};
  const issue = async()=>{
    const req={body,user:{_id:actor}};
    const {signature} = await api.issue(req,res);
    return api.issue({...req,body:{...body,signature}},res);
  };
  const {secret} = await issue();
  assert(!JSON.stringify(await Draft.find().select("+digest")).includes(secret));
  const claim = ()=>api.redeem({body:{secret}},res);
  price++;
  await assert.rejects(claim(),{status:409});
  price--;
  const claims=await Promise.allSettled([claim(),claim()]);
  assert.equal(claims.filter(c=>c.status==="fulfilled").length,1);
  const old=await issue();
  await Draft.updateMany({},{$set:{expiresAt:new Date(0)}});
  await assert.rejects(api.redeem({body:old},res),{status:410});
  await automation.read();
  async function brand(extra) {
    const b = await Connection.create({origin:"https://example.com",repairEnabled:true,supplier:id(),lastSuccess:new Date(1),...extra});
    await Listing.collection.insertOne({connection:b._id,product:id(),publicationState:"published"});
    return b;
  }
  const ready = await brand({});
  await brand({paused:true});await brand({repairEnabled:false});
  await brand({lastError:"denied"});
  const busy=await brand({});
  await Job.collection.insertOne({active:true,connection:busy._id});
  const review = await recovery.plan();
  assert.deepEqual(review.tasks.map(t=>String(t.id)),[String(ready._id)]);
  await automation.change({field:"automation",value:false,revision:0},actor);
  await assert.rejects(recovery.restore(review.fingerprint,actor),{conflict:true});
  await automation.change({field:"automation",value:true,revision:1},actor);
  const {fingerprint}=await recovery.plan();
  const attempts=await Promise.allSettled([1,2].map(()=>recovery.restore(fingerprint,actor)));
  assert.equal(attempts.filter(a=>a.status==="fulfilled").length,1);
  assert.equal(await recovery.Audit.countDocuments(),1);
  assert.equal((await recovery.plan()).tasks.length,0);
});
