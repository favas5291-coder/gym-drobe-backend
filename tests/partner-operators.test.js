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
  const c = {interval:5,syncPrice:true,syncStock:false,lastPriceSync:new Date(now-320000)};
  const check = (changes={},operator={},stalled=false) =>
    state("pricing",{ heartbeat: new Date(now), ...operator },[{...c,...changes}],stalled,now).status;
  assert.equal(check(),"Active");
  assert.equal(check({paused:true}),"Off");
  assert.equal(check({interval:0}),"Off");
  assert.equal(check({failures:1}),"Delayed");
  assert.equal(check({lastPriceSync:new Date(now-500000)}),"Delayed");
  assert.equal(check({}, {}, true),"Delayed");
  assert.equal(check({}, {heartbeat:new Date(now-95000)}),"No recent signal");
  assert.equal(check({}, {errorAt:new Date(now)}),"Retrying");
  assert.equal(check({lastPriceSync:undefined}),"Checking");
  assert.equal(state("inventory",null,[c],false,now).status,"Off");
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
