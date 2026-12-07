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
    const account=new mongoose.Types.ObjectId();
    const alt = {...choice,user:{_id:account},get:()=>accountToken};
    const accountToken=randomUUID();await insights.grant(alt);
    await insights.record({...alt,body:{...event.body,name:"checkout_started",choice:undefined}});
    const orders=mongoose.connection.collection("orders");
    await orders.insertOne({user:account,status:"confirmed",createdAt:new Date(),pricing:{currency:"INR"},
      payment:{amountsReconciled:true,grossCollected:99,refundedAmount:0,amountDue:500,totalAmount:599}});
    const money=(await insights.overview()).accounts;
    assert.equal(money.orders,1);assert.equal(money.purchasers,0);assert.equal(money.checkoutWithoutOrder,0);assert.equal(money.collectedPaise,9900);
    await insights.erase(alt);
    assert.equal((await insights.overview()).accounts,null);assert.equal(await orders.countDocuments(),1);
    const orderModel = require("../../models/Order");
    const privateOrder = new orderModel({marketing:{subject:"private-fixture", consentVersion:1}});
    assert.equal(privateOrder.toJSON().marketing,undefined);
    assert.equal(privateOrder.toObject().marketing,undefined);
    const {validateShoppingRequest} = require("../../utils/marketing/shoppingEvents");
    const search={eventName:"Search",actionId:randomUUID(),sourcePath:"/shop"};
    assert.deepEqual(validateShoppingRequest(search),search);
    assert.throws(()=>validateShoppingRequest({...search,term:"raw free text"}));
    const {Config,Consent:Ads,Event:Outbox} = require("../../models/MarketingStore");
    const {queuePublicEvent,consentSubject}=require("../../utils/marketing/events");
    const {createMarketingWorker}=require("../../utils/marketing/worker");
    process.env.META_CAPI_ACCESS_TOKEN="isolated-fixture-only";
    await Config.create({_id:"meta",enabled:true,policiesReviewed:true,datasetId:"123456789",pixelEnabled:true,capiEnabled:true,
      apiVersion:"v26.0",testMode:true,testEventCode:"isolated-fixture",allowedEvents:["Search"]});
    const bearer="mkt_"+"a".repeat(64), adReq={get:key=>key==="X-GymDrobe-Marketing" ? bearer : undefined};
    const advertisingSubject=consentSubject(adReq);
    await Ads.create({_id:advertisingSubject,granted:true,version:1,matching:false,agent:"Isolated test browser",
      expiresAt:new Date(Date.now()+86400000),preferenceTime:new Date()});
    const request={...search,consentVersion:1};
    const first=await queuePublicEvent(adReq,request),second=await queuePublicEvent(adReq,request);
    assert.ok(first?.eventId);assert.equal(first.eventId,second.eventId);assert.equal(await Outbox.countDocuments(),1);
    const deliveries=[];
    const worker=createMarketingWorker({fetchImpl:async (_url,options)=>{
      const payload=JSON.parse(options.body);deliveries.push(payload);
      return new Response(JSON.stringify({events_received:1}),{status:200});
    }});
    await worker.runOnce();assert.equal(deliveries.length,1);
    assert.equal(deliveries[0].data[0].event_id,first.eventId);
    assert.equal(deliveries[0].data[0].event_time,first.eventTime);assert.equal(deliveries[0].test_event_code,"isolated-fixture");
    assert.equal((await Outbox.findOne({eventId:first.eventId})).state,"accepted");
    await queuePublicEvent(adReq,{...request,actionId:randomUUID()});
    await Ads.updateOne({_id:advertisingSubject},{$set:{granted:false},$inc:{version:1}});
    await worker.runOnce();assert.equal(deliveries.length,1);worker.stop();
    console.log("PASS isolated worker deduplicates, matches Pixel receipt and original timestamp, sends test code, and suppresses withdrawn exports");
    console.log("PASS private order attribution omitted from serialization and optional Search rejects raw terms");
    console.log("PASS exact account exclusions, ₹99 collected on a ₹599 order, deletion preserves essential order");
    console.log("PASS separate consent, deduplicated retries, repeat cap, account isolation, rejected identity and purchase fields, deletion, late grant and withdrawal");
  } finally { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }
})().catch(err=>{console.error(err);process.exitCode=1});
