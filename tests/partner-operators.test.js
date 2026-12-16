"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { state } = require("../utils/partner/operators");
const { observe } = require("../utils/partner/signals");
const { afterScan } = require("../utils/partner/inventory");

test("anomaly model needs evidence, reports changes once and never rewrites product inputs", () => {
  const events = [];
  const source = { syncPrice:true, syncStock:true };
  const row = {
    source:{name:"Cap", variants:[{id:1},{id:2}]},
    inventory:{state:"in",options:[{available:true},{count:1}]},
    pricingDetails:[{sourcePaise:34900},{sourcePaise:34900}],
  };
  for (let i=0;i<8;i++) observe(row, source, {}, events);
  assert.equal(events.length,0);
  const before = structuredClone(row.baseline);
  row.inventory.state = "unknown";
  row.pricingDetails[0].sourcePaise = NaN;
  observe(row,source,{},events);
  assert.deepEqual(row.baseline,before);
  row.inventory = {state:"partial",options:[{count:0},{available:true}]};
  row.pricingDetails[0].sourcePaise = 59900;
  for (let i=0;i<2;i++) observe(row,source,{},events);
  assert.deepEqual(events.map(e=>e.type),["stock-anomaly","price-anomaly"]);
  assert.equal(row.pricingDetails[0].sourcePaise,59900);
  assert.equal(row.inventory.options[0].count,0);
  row.source.variants[0].id = 9;
  observe(row,source,{},events);
  assert.equal(row.baseline.price.n,1);
  assert.equal(events.length,2);
});

test("manager health requires a working scheduler, enabled brand, recent pulse and fresh success", () => {
  const now = Date.now();
  const c = {_id:"A",interval:5,syncPrice:true,syncStock:false,lastPriceSync:new Date(now-320000)};
  const check = (changes={},operator={},jobs=new Map()) =>
    state("pricing",{ heartbeat: new Date(now), ...operator },[{...c,...changes}],jobs,now).status;
  assert.equal(check(),"Active");
  assert.equal(check({paused:true}),"Off");
  assert.equal(check({interval:0}),"Off");
  assert.equal(check({failures:1}),"Delayed");
  assert.equal(check({lastPriceSync:new Date(now-500000)}),"Delayed");
  const stalled = new Map([["A", {status:"running",leaseUntil:new Date(now-65000)}]]);
  assert.equal(check({}, {}, stalled),"Delayed");
  assert.equal(check({_id:"B"}, {}, stalled),"Active");
  assert.equal(check({}, {heartbeat:new Date(now-95000)}),"No recent signal");
  assert.equal(check({}, {errorAt:new Date(now)}),"Retrying");
  assert.equal(check({lastPriceSync:undefined}),"Checking");
  assert.equal(state("inventory",null,[c],stalled,now).status,"Off");
});

test("long catalogue scans report recent page progress separately from complete refreshes", () => {
  const now = Date.now();
  const signal = {heartbeat:new Date(now)};
  const old = new Date(now-720000);
  const brand = {_id:"A", interval:5, syncStock:true, lastStockSync:old};
  const job = {status:"running", mode:"sync", page:53, observedAt:new Date(now-14000),
    updatedAt:new Date(now), leaseUntil:new Date(now+25000)};
  const check = (change, source={}) => state("inventory", signal, [{...brand,...source}],
    new Map([["A",{...job,...change}]]), now);
  const health = check({});
  assert.equal(health.status, "Delayed");
  assert.equal(health.delayed, 1);
  assert.deepEqual(health.delays, {scanning:1});
  assert.deepEqual(health.lastCheck, old);
  assert.deepEqual(check({status:"queued", due:new Date(now+1000)}).delays, {scanning:1});
  for (const patch of [{mode:"prepare"}, {mode:"activate"}, {activeOnly:true}, {remaining:true},
    {existingOnly:true}, {observedAt:old}, {observedAt:new Date(now+1)}, {page:0}])
    assert.deepEqual(check(patch).delays, {overdue:1}, JSON.stringify(patch));
  assert.deepEqual(check({attempts:1}).delays, {retrying:1});
  assert.deepEqual(check({status:"queued", due:old}).delays, {stalled:1});
  assert.deepEqual(check({leaseUntil:null, updatedAt:old}).delays, {stalled:1});
  const first = check({}, {createdAt:old, lastStockSync:null});
  assert.deepEqual(first.delays, {scanning:1});
  assert.equal(first.lastCheck, null);
  assert.equal(check({}, {lastStockSync:new Date(now)}).status, "Active");
  const review = {...brand, awaitingPublication:true, nextRun:new Date(now+120000)};
  assert.deepEqual(state("inventory", signal, [review], new Map(), now).delays, {scheduled:1});
  assert.deepEqual(state("inventory", signal, [{...review,failures:1}], new Map(), now).delays, {failed:1});
});

test("the supervisor keeps a slow brand open without attempting duplicate scheduler recovery", async t => {
  const { plan, restore } = require("../utils/operations/dispatch");
  const { roles, catalogueWork } = require("../utils/operations/health");
  const { Job, Connection, Listing } = require("../models/PartnerImport");
  const { Task } = require("../models/DepartmentCase");
  const now = new Date(), old = new Date(+now-720000);
  const brand = {_id:"A", interval:5, syncStock:true, lastStockSync:old, lastSuccess:old,
    repairEnabled:true, failures:0};
  const job = {connection:"A", mode:"sync", status:"running", page:3, observedAt:new Date(+now-1500),
    leaseUntil:new Date(+now+25000)};
  const mock = (model, rows) => t.mock.method(model, "find", () => ({
    sort(){ return this; }, select(){ return this; }, maxTimeMS(){ return this; },
    lean(){ return model === Listing ? {cursor:() => rows} : structuredClone(rows); },
  }));
  mock(Job, [job]);
  mock(Connection, [brand]);
  mock(Listing, []);
  mock(Task, []);
  t.mock.method(Job, "exists", () => assert.fail("active scan already observed"));
  const [{row, source}] = await plan({}, {}, now);
  assert.equal(row.state, "assigned");
  assert.match(row.action, /Recent pages/);
  assert.deepEqual(row.observedAt, old);
  assert.equal(await restore(source, now), false);
  const inventory = state("inventory", {heartbeat:now}, [brand], new Map([["A",job]]), +now);
  // A second brand has already staged its page for the pricing worker.
  // Preserve its valid lease when the first brand's reader stalls.
  const pricingJob = { ...job, connection:"B", staged:{rows:[]} };
  const pricing = state("pricing", {heartbeat:now}, [{...brand,_id:"B",syncPrice:true,lastPriceSync:now}],
    new Map([["B",pricingJob]]), +now);
  t.mock.method(Job, "aggregate", pipeline => ({
    option: async () => pipeline[0].$match.active ? [job, pricingJob].map(row => ({
      pricing: !!row.staged, running: row.status === "running", leaseUntil: row.leaseUntil,
    })) : [],
  }));
  const result = roles({catalogue:{inventory, pricing}, brands:2, work:await catalogueWork(now)}, +now);
  assert.match(result.find(r=>r.id==="inventory").detail, /1 delayed · 1 with recent page progress/);
  assert.equal(result.find(r=>r.id==="research").status, "Processing");
  job.leaseUntil = old;
  assert.match((await plan({}, {}, now))[0].row.action, /stalled/);
  const stalled = state("inventory", {heartbeat:now}, [brand], new Map([["A",job]]), +now);
  const stages = roles({catalogue:{inventory:stalled, pricing}, brands:2, work:await catalogueWork(now),
    latest:{updatedAt:now}}, +now);
  assert.equal(stages.find(r=>r.id==="research").status, "Delayed");
  assert.equal(stages.find(r=>r.id==="listing").status, "Processing");
  const unknown = roles({catalogue:{inventory, pricing}, brands:2, latest:{updatedAt:now}}, +now);
  assert.equal(unknown.find(r=>r.id==="listing").status, "No recent signal");
});

test("short schedules meet the 3 AM India recovery run and manual schedules stay manual", () => {
  const start=Date.parse("2026-12-10T21:29:00Z");
  assert.equal(afterScan(5,start,start+2000).toISOString(),"2026-12-10T21:30:00.000Z");
  assert.equal(afterScan(0,start,start+2000),null);
});

test("only slow private sitemap scans leave extra review time",()=>{
  const {afterCatalogue}=require("../utils/partner/inventory");
  const now=Date.parse("2026-12-13T16:00:00Z");
  const job={discoveryMethod:"sitemap",createdAt:new Date(now-3600000)};
  const source={awaitingPublication:true,interval:5};
  assert.equal(+afterCatalogue(source,job,now),now+1800000);
  assert.equal(+afterCatalogue({...source,awaitingPublication:false},job,now),now+30000);
  assert.equal(afterCatalogue({...source,interval:0},job,now),null);
  assert.equal(+afterCatalogue(source,{...job,createdAt:new Date(now-2000)},now),now+298000);
});
