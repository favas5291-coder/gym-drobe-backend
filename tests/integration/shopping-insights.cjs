const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const insights = require("../../utils/shoppingInsights");

(async () => {
  const uri = process.env.GYMDROBE_TEST_MONGO_URI || "";
  if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/gymdrobe_fixture_[a-z0-9_]+\?/.test(uri) || !uri.includes("replicaSet=")) throw Error("Loopback replica set required");
  await mongoose.connect(uri, { dbName:"gymdrobe_fixture_insights_"+randomUUID().replaceAll("-","") });
  try {
    await Promise.all([mongoose.model("ShoppingInsightConsent").init(),mongoose.model("ShoppingInsightEvent").init()]);
    const id = randomUUID(), session = randomUUID();
    const req = body => ({body,get:()=>id});
    const choice = req({policy: insights.policy});
    const event = req({action:randomUUID(),session,name:"need_selected",choice:"carry-gear"});
    process.env.SHOPPING_INSIGHTS_ENABLED="false";
    await assert.rejects(insights.grant(choice),{status:503});
    process.env.SHOPPING_INSIGHTS_ENABLED="true";
    await assert.rejects(insights.record(event),{status:403});
    await insights.grant(choice);
    await Promise.all([insights.record(event),insights.record(event)]);
    await insights.record(req({...event.body,action:randomUUID()}));
    await assert.rejects(insights.record({...event,user:{_id:new mongoose.Types.ObjectId()}}),{status:403});
    await assert.rejects(insights.record(req({...event.body,userId:"forged"})),{status:400});
    await assert.rejects(insights.record(req({...event.body,name:"Purchase"})),{status:400});
    const report=await insights.overview();
    assert.equal(report.visitors,1); assert.equal(report.events[0].count,2);
    assert.deepEqual((await insights.summary(event)).interests,[{label:"carry-gear",score:1}]);
    await insights.erase(choice);
    assert.equal((await insights.overview()).visitors,0);
    await assert.rejects(insights.record(event),{status:403});
    await assert.rejects(insights.grant(choice),{status:409});
    assert.equal(await mongoose.connection.collection("orders").countDocuments(),0);
    console.log("PASS separate consent, deduplicated retries, repeat cap, account isolation, rejected identity and purchase fields, deletion, late grant and withdrawal");
  } finally { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }
})().catch(err=>{console.error(err);process.exitCode=1});
