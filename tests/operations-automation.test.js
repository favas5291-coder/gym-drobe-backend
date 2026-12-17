"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const settings = require("../utils/operations/automation");
const { Control } = require("../models/Purchasing");
const { inScope } = require("../utils/purchasing/policy");

test("manual master takes precedence over every worker and cannot bypass an existing spending hold", async () => {
  const policy = {enabled: true, preference: "automatic", approvedAt: new Date(100)};
  const order = {createdAt:new Date(200)};
  assert(inScope(policy, {}, order));
  assert(!inScope(policy, {automation:false}, order));
  assert(!inScope(policy, {automation:true, paused:true}, order));
  for (const field of ["catalogue","drafts","outreach"]) {
    assert(!settings.enabled({automation:false,[field]:true},field));
    assert(!settings.enabled({automation:true,[field]:false},field));
    assert(settings.enabled({},field));
  }
  for (const field of ["paused","resumedAt","fence","__proto__"])
    await assert.rejects(settings.change({field, value:true, revision:0},"owner"),{conflict:true});
});

const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("cross-process stop, stale write rejection, safe restart and purchase cutoff on a disposable replica", {
  skip: !port && "Set GYMDROBE_WATCHDOG_MONGO_PORT to a disposable localhost rs0 replica port."
}, async t => {
  assert.match(port,/^\d{4,5}$/);
  const uri = "mongodb://127.0.0.1:"+port+"/control_"+new mongoose.Types.ObjectId()+"?replicaSet=rs0&directConnection=true";
  const connect = () => mongoose.connect(uri, {serverSelectionTimeoutMS:4000});
  await connect();
  t.after(async()=>{await mongoose.connection.dropDatabase(); await mongoose.disconnect();});
  const actor = new mongoose.Types.ObjectId();
  const old = await settings.read();
  assert(await settings.maySend());
  await Control.updateOne({_id:"global"},{$set:{paused:true}});
  const update=(field,value,revision)=>settings.change({field,value,revision},actor);
  await update("drafts",false,0);
  const before = await settings.read();
  await mongoose.connection.transaction(s=>settings.checkpoint("catalogue",before,s));
  await update("automation",false,1);
  await assert.rejects(update("automation",true,1),{conflict:true});
  assert(!await settings.maySend());
  await assert.rejects(mongoose.connection.transaction(s=>settings.checkpoint("catalogue",before,s)),{code:"OWNER_PAUSED"});
  await mongoose.disconnect();
  await connect();
  assert.equal((await settings.read()).automation,false);
  await update("automation",true,2);
  const resumed=await settings.read();
  assert(resumed.paused && !resumed.drafts && resumed.automation);
  assert.equal(resumed.revision,3);
  assert(!await settings.maySend(new Date(1)));
  assert(!inScope({enabled:true,preference:"automatic",approvedAt:new Date(1)}, {...resumed,paused:false},{createdAt:new Date(2)}));
  await assert.rejects(mongoose.connection.transaction(s=>settings.checkpoint("catalogue",old,s)),{code:"OWNER_PAUSED"});
  const info=await settings.overview();
  assert(info.spendingPaused && !info.settings.drafts);
  assert.equal((await Control.findById("global").lean()).changes.length,3);
});
