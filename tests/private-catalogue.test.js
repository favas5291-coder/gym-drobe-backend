const assert = require("node:assert/strict");
const {test} = require("node:test");
const {address, facts, failure, retrieve}=require("../utils/partner/privateCatalogue");
const origin="https://catalogue.example";
test("draft addresses cannot include credentials, private IPs, shopping actions or different sellers",()=>{
 for(const bad of ["https://x:y@example.test/","https://127.0.0.1/","https://example.com/a","/p?token=a","/checkout/cart","http://catalogue.example/a"])
   assert.throws(()=>address(bad,origin));
 assert.equal(address("/p/?utm_source=ad&variant=7",origin),origin+"/p?variant=7");
});
test("drafts store separate unverified option facts and discard controls and unlicensed copy",()=>{
 const row=facts({url:"/item",id:1,name:"Top",images:["x"],autoPublish:true,description:"a",variants:[
   {sku:"ABC",size:"XS",sourcePrice:300,regularPrice:700,stock:0,verified:true,available:true},
   {sku:"XYZ",size:"M",mrp:900,weight:"500g",flavour:"Plain",url:"/item?variant=4"}]},origin);
 assert.deepEqual(row.facts,{name:"Top"});
 assert.deepEqual(row.options[0],{sku:"ABC",size:"XS",sourcePrice:300,regularPrice:700,stock:0});
 assert.equal(row.options[1].url,origin+"/item?variant=4");
 assert.equal(row.options[1].mrp,900);
 assert.throws(()=>facts({name:"Bad",url:"/bad",variants:[{url:"https://else.example/path"}]},origin));
});
test("access refusal stops automated reads, transient delays honor Retry-After and stop after bounded attempts",()=>{
 assert.equal(failure({httpStatus:403},1).status,"blocked");
 assert.ok(failure({httpStatus:429,retryAfterMs:600000},1).due>=Date.now()+599900);
 assert.equal(failure({httpStatus:502},4).status,"blocked");
});
test("private feeds use robots rules before fetching and never send supplier authentication",async()=>{
 const calls=[];
 await assert.rejects(()=>retrieve({origin,entry:origin+"/catalogue.xml",kind:"feed"}, async(s,url,types,opts)=>{
   calls.push(url);
   assert.equal(s.credential,undefined);
   assert.equal(opts.anonymous,true);
   return {buffer:Buffer.from("User-agent: *\nDisallow: /catalogue.xml\n")};
 }),/robots/);
 assert.deepEqual(calls,[origin+"/robots.txt"]);
});
test("newly advertised feeds and their continuation links stay public and read-only",async()=>{
 const adapters=require("../utils/partner/adapters");
 const source={origin:"https://discovery.example",credential:"unused-private-value"};
 const reader=async (s,url,types,options)=>{
   assert.equal(options.anonymous,true);
   const path=new URL(url).pathname;
   if(path==="/robots.txt")return {buffer:Buffer.from("User-agent: *\nAllow: /\n")};
   if(path==="/")return {buffer:Buffer.from('<link rel="product-feed" href="/checkout">')};
   assert.equal(path,"/catalogue");
   return {type:"application/json",buffer:Buffer.from('{"products":[]}')};
 };
 await assert.rejects(()=>adapters.detect(source,reader),/public catalogue/);
 const detected={...source,feed:source.origin+"/catalogue",platform:"feed",discoveredFeed:true};
 assert.deepEqual((await adapters.page(detected,null,reader)).rows,[]);
 await assert.rejects(()=>adapters.page(detected,source.origin+"/cart",reader),/public catalogue/);
});
