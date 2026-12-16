"use strict";
const assert = require("node:assert/strict");
const {randomBytes} = require("node:crypto");
const mongoose = require("mongoose");
const {enqueue,tick}=require("../../utils/partner/privateCatalogue");
const {Batch,Draft}=require("../../models/CatalogueDraft");
const {Connection,Listing}=require("../../models/PartnerImport");
const origin="https://authorised.example";
const uri="mongodb://127.0.0.1:"+Number(process.env.PARTNER_TEST_PORT || 27157)+"/private_drafts_"+randomBytes(6).toString("hex")+"?directConnection=true";
(async()=>{
  await mongoose.connect(uri);
  try {
    await Promise.all([Batch,Draft].map(model=>model.init()));
    const rows=Array.from({length:125},(_,i)=>({id:i,url:"/item/"+i,name:"Fixture "+i,
      variants:[{sku:"SKU"+i,size:"M",stock:1,sourcePrice:399}]}));
    const actor=new mongoose.Types.ObjectId();
    const started=await Promise.all([enqueue(origin,actor,rows),enqueue(origin,actor,rows)]);
    assert.equal(started.filter(r=>r.queued).length,1);
    const offline=()=>{throw Error("Unexpected request");};
    await tick(offline);
    assert.equal(await Draft.countDocuments(),100);
    const job=await Batch.findOne().lean();
    assert.equal(job.page,1);
    await Batch.updateOne({_id:job._id},{$set:{status:"reading",lease:"abandoned",until:new Date(0)}});
    await mongoose.disconnect();
    await mongoose.connect(uri);
    await tick(offline);
    assert.equal(await Draft.countDocuments(),125);
    assert.equal((await Batch.findOne()).status,"complete");
    await enqueue(origin,actor,[...rows,rows[0],{name:"Malformed",url:"/x"}]);
    await tick(offline);await tick(offline);
    const again=await Batch.findOne();
    assert.equal(again.status,"partial");
    assert.equal(again.repeated,1);
    assert.equal(again.added,0);
    assert.equal(again.skipped,1);
    assert.equal(await Draft.countDocuments(),125);
    const first=await Draft.findOne({externalId:"0"}).lean();
    await enqueue(origin,actor,[{...rows[0],unsupported:true,variants:[{sku:"SKU0",size:"M"}]}]);
    await tick(offline);
    assert.equal((await Batch.findOne()).status,"partial");
    assert.deepEqual(await Draft.findById(first._id).lean(),first);
    const entry="https://other.example";
    await enqueue(entry,actor);
    const reader=async (source,url,types,opts)=>{
      assert.equal(opts.anonymous,true);
      const pathname=new URL(url).pathname;
      if(pathname==="/robots.txt")return {buffer:Buffer.from("User-agent: *\nAllow: /")};
      if(pathname==="/")return {buffer:Buffer.from('<link rel="product-feed" href="/feed.json">')};
      assert.equal(pathname,"/feed.json");
      const products=[{...rows[0],images:[entry+"/item.png"],currency:"INR"}];
      return {type:"application/json",buffer:Buffer.from(JSON.stringify({products,total:1}))};
    };
    await tick(reader);
    assert.equal((await Batch.findOne({origin:entry})).status,"complete");
    assert.equal(await Draft.countDocuments(),126);
    assert.equal(await Connection.countDocuments(),0);
    assert.equal(await Listing.countDocuments(),0);
    console.log("PASS 125 private file products, repeated submission, bad row, restart, reimport added 0 duplicates, anonymous homepage feed added 1. No supplier or public records created.");
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
