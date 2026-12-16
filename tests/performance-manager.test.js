"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {valid, meter, apiName, isProbe, probeId, distributions, accumulate} =
  require("../utils/operations/speedSamples");
const {sweep, measure, summarize, availability, regressions} =
  require("../utils/operations/performance");
const {checks, production, photoUrl, itemFor, storefront} = require("../utils/operations/speedProbes");

const validBody = {page:"home",device:"mobile",metrics:{LCP:1234, CLS:0.01}};

test("field samples contain only fixed, numeric performance fields", () => {
  assert.equal(valid(validBody),true);
  for (const body of [
    {}, null, {...validBody, customer:1}, {...validBody,page:"/account/1"},
    {...validBody,device:"no"}, {...validBody,metrics:{TTFB:NaN}},
    {...validBody,metrics:{LCP:-1}}, {...validBody,metrics:{INP:120001}},
    {...validBody,metrics:{CLS:101}}, {...validBody,metrics:{URL:"/checkout"}},
    {...validBody,metrics:{constructor:12}}, {...validBody,metrics:{CLS:"1"}},
  ]) assert.equal(valid(body),false);
});

test("one bounded batch, no raw visits, disallowed origins and privacy signals ignored", async () => {
  const docs = [];
  const readings = meter(doc => docs.push(doc));
  const response = { status(n) {this.code=n;return this;}, end(){return this.code;} };
  function send(headers) {
    return readings.vitals({body:validBody,get:key => headers[key]}, response);
  }
  const origin = "https://www.gymdrobe.com";
  assert.equal(send({origin:"https://example.org"}),403);
  assert.equal(send({origin,dnt:"1"}),204);
  assert.equal(send({origin,"sec-gpc":"1"}),204);
  assert.equal(send({origin}),204);
  assert.equal(send({origin}),204);
  await readings.close();
  assert.equal(docs.length,1);
  assert.deepEqual(docs[0].histograms,{mobile_LCP:{1234:2},mobile_CLS:{10:2}});
  assert.deepEqual(Object.keys(docs[0]).sort(),["at","histograms"]);
});

test("p75 weights by observation, not number of server windows", () => {
  const bins = {};
  accumulate(bins,{api_Product:{100:2},mobile_CLS:{50:2}});
  accumulate(bins,{api_Product:{200:1,400:1},mobile_CLS:{123:1,900:1}});
  const {field,apis} = distributions(bins);
  assert.deepEqual(field,[{device:"mobile",metric:"CLS",samples:4,p75:0.123,target:0.1}]);
  assert.deepEqual(apis,[{name:"Product",samples:4,p50:100,p75:200,p95:400,target:300}]);
  assert.equal(regressions([{samples:19,p75:301,target:300}]),0);
  assert.equal(regressions([{samples:20,p75:301,target:300}]),1);
});

test("streaming one hundred thousand observations uses a bounded histogram", () => {
  const bins = {};
  for (let n=0; n<100000; n++) accumulate(bins,{api_Search:{[n%10]:1}});
  assert.equal(Object.keys(bins.api_Search).length,10);
  assert.deepEqual(distributions(bins).apis[0],{name:"Search",p50:4,p75:7,p95:9,samples:100000,target:400});
});

test("API telemetry omits private routes and distinguishes internal requests", () => {
  assert.equal(apiName("GET","/api/products/sample-slug"),"Product");
  assert.equal(apiName("GET","/api/products/admin"),undefined);
  assert.equal(apiName("POST","/api/payments/checkout/quote"),"Quote");
  assert.equal(apiName("POST","/api/payments/razorpay/order"),undefined);
  const headers = {"x-gymdrobe-probe":probeId};
  assert.equal(isProbe({headers,socket:{remoteAddress:"127.0.0.1"}}),true);
  assert.equal(isProbe({headers,socket:{remoteAddress:"192.0.2.1"}}),false);
});

test("a missed observation never becomes a success and cooldowns survive restarts",async () => {
  const start = new Date(1800000000000);
  const after = n => new Date(+start + n*60000);
  const def = checks.find(c=>c.name === "search");
  const fail = await measure(def,null,start,async () => { throw Error(); });
  assert.equal(fail.failures,1);
  const cached = await measure(def,fail,after(4),async () => true);
  assert.equal(cached,fail);
  const second = await measure(def,fail,after(5),async () => false);
  const unhealthy = {completedAt:after(5),checks:[second]};
  assert.equal(summarize(unhealthy,after(5)).status,"degraded");
  assert.equal(summarize(unhealthy,after(12)).status,"stale");
  assert.equal(summarize(unhealthy,after(12)).missed,1);
  const ok = await measure(def,second,after(10),async () => true, () => 100);
  assert.equal(ok.failures,0);
  assert.equal(summarize({completedAt:after(10),checks:[ok]},after(10)).status,"healthy");
  const rows = [{at:start,checks:[fail]},{at:after(4),checks:[cached]},
    {at:after(5),checks:[second]},{at:after(10),checks:[ok]}];
  assert.deepEqual(availability(rows).get("search"),{attempts:3,failed:2});
});

test("production guards and image host restrictions", () => {
  assert.equal(production({}),false);
  const live = {RENDER_EXTERNAL_HOSTNAME:"gym-drobe-backend.onrender.com"};
  assert.equal(production(live),true);
  assert.equal(production({...live,GYMDROBE_ENV:"staging"}),false);
  assert.equal(production({...live,NODE_ENV:"test"}),false);
  const valid = "https://cdn.shopify.com/s/files/0/test.jpg";
  assert.equal(photoUrl(valid+"?v=123"),valid);
  for (const bad of ["https://localhost:1234/","https://example.org/x.png",
    "https://coitonic.com/admin", "http://coitonic.com/cdn/shop/products/x.png",
    "https://www.gymdrobe.com@localhost/images/x.jpg"])
    assert.equal(photoUrl(bad),undefined);
});

test("read-only cart checks select one available variant and no previews", () => {
  const p = {_id:"123",colors:["Black"],sizes:["S","M"],
    variants:{Black:{S:0,M:1}},price:699};
  assert.equal(itemFor([{...p,catalogueOnly:true}]),undefined);
  assert.deepEqual(itemFor([p]),{price:699,
    item:{id:"123",quantity:1,selectedColor:"Black",selectedSize:"M"}});
});

test("only the winning lease can report a verified result",async () => {
  const now = new Date();
  let reads = 0;
  const run = () => Object.fromEntries(checks.map(({name}) => [name,async () => {reads++;return true;}]));
  const busy = {findOneAndUpdate:async () => {throw Object.assign(Error(),{code:11000});}};
  assert.equal(await sweep(now,null,busy,run),null);
  assert.equal(await sweep(now,{_id:Math.floor(+now/60000)},{},run),null);
  assert.equal(reads,0);
  let token;
  const db = {
    async findOneAndUpdate(filter,update) {
      token = update.$set.token;
      assert.equal(filter.completedAt,null);
      assert.equal(filter.until.$lte,now);
    },
    async updateOne(filter,update) {
      assert.equal(filter.token,token);
      assert.equal(filter.until.$gt,update.$set.completedAt);
      return {matchedCount:0};
    },
  };
  assert.equal(await sweep(now,null,db,run),null);
  assert.equal(reads,checks.length);
  db.updateOne = async () => ({matchedCount:1});
  assert.equal((await sweep(now,null,db,run)).status,"healthy");
});

test("home and cart look for the real #app mount and permit only the same path on the apex",async () => {
  const html = body => new Response(body,{headers:{"content-type":"text/html; charset=utf-8"}});
  for (const path of ["/","/cart"]) {
    assert.equal(await storefront(path,async () => html('<div id="app"></div>')),true);
    const calls = [];
    assert.equal(await storefront(path,async (url,options) => {
      calls.push(url);
      assert.equal(options.redirect,"manual");
      assert.equal(options.credentials,"omit");
      return calls.length === 1 ? Response.redirect("https://gymdrobe.com"+path,308) :
        html('<div class="layout" id=app></div>');
    }),true);
    assert.deepEqual(calls,["https://www.gymdrobe.com"+path,"https://gymdrobe.com"+path]);
  }
  for (const location of ["https://gymdrobe.com/login","https://example.org/",
    "http://gymdrobe.com/","https://gymdrobe.com/?test=1"]) {
    let calls = 0;
    assert.equal(await storefront("/",async () => {
      calls++;
      return Response.redirect(location,302);
    }),false);
    assert.equal(calls,1);
  }
  assert.equal(await storefront("/",async () => html('<div id="root"></div>')),false);
  assert.equal(await storefront("/",async () => html('<div data-id="app"></div>')),false);
  assert.equal(await storefront("/",async () => new Response('<div id="app"></div>')),false);
  assert.equal(await storefront("/other",async () => {throw Error("unexpected access");}),false);
});
