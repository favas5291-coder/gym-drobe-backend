"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { publicProductJson } = require("../utils/publicProductJson");
const { meter, volume } = require("../utils/operations/traffic");
const { Traffic } = require("../models/Operations");

test("public product JSON negotiates compression without caching or logging a selection", async t => {
  const app = express(), rows = [];
  const m = meter(row => rows.push(row));
  const product = { id:"example-sku", name:"T-shirt ₹799", stock:1, price:799,
    gallery:Array(40).fill("https://example.org/preview/item.webp") };
  app.use(m.observe);
  app.get("/product", (req,res)=> {
    res.set("Cache-Control","no-store").vary("Origin");
    return publicProductJson(req,res,{success:true,product});
  });
  app.get("/small", (req,res)=>publicProductJson(req,res,{success:true}));
  app.get("/account", (_req,res)=>res.json(product));
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await new Promise(resolve=>server.once("listening",resolve));
  const request = (encoding,url="/product")=>fetch("http://127.0.0.1:"+server.address().port+url,{headers:{"Accept-Encoding":encoding}});
  for (const [header,codec] of [["br","br"],["gzip","gzip"],["gzip;q=1, br;q=0.1","gzip"],["br;q=0, gzip;q=0, identity",null]]) {
    const response = await request(header);
    assert.equal(response.headers.get("content-encoding"),codec);
    assert.match(response.headers.get("vary"),/Origin, Accept-Encoding/);
    assert.equal(response.headers.get("cache-control"),"no-store");
    const data=await response.json();
    assert.deepEqual(data,{success:true,product});
    if(codec) assert.ok(+response.headers.get("content-length") < Buffer.byteLength(JSON.stringify(data)));
    product.price++;
    product.stock=0;
  }
  assert.equal((await request("gzip","/small")).headers.get("content-encoding"),null);
  assert.equal((await request("gzip, identity;q=0","/small")).headers.get("content-encoding"),"gzip");
  assert.equal((await request("br;q=0,gzip;q=0,identity;q=0")).status,406);
  assert.equal((await request("br","/account")).headers.get("content-encoding"),null);
  await m.stop();
  assert.equal(rows.reduce((n,row)=>n+row.publicBodies,0),6);
  assert.ok(rows[0].responseBytes < rows[0].plainBytes);
  assert.doesNotMatch(JSON.stringify(rows), /shirt|sku|preview|product|account/);
  for(const row of rows) await new Traffic(row).validate();
});

test("an absent byte history is unknown instead of zero usage",async t=>{
  const now = new Date("2026-01-02T00:00:00Z");
  t.mock.method(Traffic,"aggregate",pipeline=>{
    assert.deepEqual(pipeline[0].$match.at,{$gte:new Date("2026-01-01T00:00:00Z"),$lte:now});
    return {option:async()=>[]};
  });
  assert.equal(await volume(now),null);
});
