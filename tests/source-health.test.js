"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {rules} = require("../utils/partner/crawl");
const {classify} = require("../utils/partner/verificationQueue");
const {failure} = require("../utils/partner/privateCatalogue");
const origin = "https://shop.example.com";
const home = {origin,feed:origin+"/",platform:"feed",currency:"INR",brand:"Demo"};
const html = body=>({buffer:Buffer.from(body),type:"text/html"});
const good={name:"Whey",id:"054",url:"/whey",brand:"Demo",currency:"INR",sourcePrice:125,sku:"000654"};
const reader = (body, rows=[good]) => async (_,url,types,options)=>{
  if (url.endsWith("/robots.txt")) return {buffer:Buffer.from("User-agent: *\nAllow: /")};
  if (url===origin+"/") {assert.ok(options.anonymous); return html(body);}
  assert.equal(url,origin+"/goods.json");
  return {type:"application/json",buffer:Buffer.from(JSON.stringify({products:rows}))};
};
test("policy read failures preserve retry timing and do not simulate explicit denial", async()=>{
  const unreachable=Object.assign(Error("network"),{httpStatus:429,retryAfterMs:87000});
  await assert.rejects(rules({origin:"https://temporary.example.com"},async()=>{throw unreachable;}), e=>{
    assert.equal(classify(e),"unreachable"); assert.equal(failure(e,1).status,"retrying");
    return e.retryAfterMs===87000;
  });
  await assert.rejects(rules({origin:"https://unknown.example.com"},async()=>html("<html>error")),e=>classify(e)==="policy-unknown");
});
test("a public homepage saved as a feed previews the advertised catalogue without changing the connection", async()=>{
  const {check}=require("../utils/partner/sourceHealth");
  const result=await check(home,reader('<link rel="product-feed" href="/goods.json">'));
  assert.equal(result.valid,true);assert.equal(result.type,"website");
  assert.ok(result.fields.includes("sku"));assert.equal(home.feed,origin+"/");
  assert.ok(!JSON.stringify(result).includes("000654"));
});
test("denials, sign-in, bad identities, non-INR, empty and previously authorised feeds stay separate",async()=>{
  const {check}=require("../utils/partner/sourceHealth");
  const link='<link rel="product-feed" href="/goods.json">';
  for (const [page,rows,issue] of [[link,[],"empty"],[link,[{...good,brand:"Other"}],"no-catalogue"],
    [link,[{...good,currency:"USD"}],"no-catalogue"],['<input type="password">'+link,[good],"needs-access"]]) {
    const result=await check(home,reader(page,rows));
    assert.equal(result.valid,false);assert.equal(result.issue,issue);
  }
  for(const patch of [{credential:"secret"},{lastSuccess:new Date()}]){
    let calls=0;
    const result=await check({...home,...patch},async()=>{calls++;return html(link)});
    assert.equal(result.valid,false);assert.equal(calls,1);
  }
});
