"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { searchCache } = require("../utils/searchCache");
const settle = () => new Promise(resolve => setImmediate(resolve));

test("cold readers and proactive refresh share one build, stale reads stay responsive",async () => {
  let now = 0, calls = 0, release;
  const cache = searchCache(() => new Promise(resolve => {
    calls++;
    release = resolve;
  }),() => now);
  const warm = cache.warm();
  const first = cache.read();
  const second = cache.read();
  await settle();
  assert.equal(calls,1);
  release("first");
  await warm;
  assert.deepEqual(await first,{index:"first",stale:false});
  assert.deepEqual(await second,await first);
  now += 16000;
  assert.deepEqual(await cache.read(),{index:"first",stale:true});
  assert.deepEqual(await cache.read(),{index:"first",stale:true});
  assert.equal(calls,2);
  release("second");
  await settle();
  assert.deepEqual(await cache.read(),{index:"second",stale:false});
  await cache.warm();
  assert.equal(calls,2);
  now += 91000;
  const third = cache.warm();
  await settle();
  assert.equal(calls,3);
  release("third");
  await third;
  assert.equal((await cache.read()).index,"third");
});

test("a save during a cold build discards its result for every waiting request",async () => {
  let calls = 0, release;
  const cache = searchCache(() => ++calls === 1 ? new Promise(resolve => {release=resolve;}) : "new");
  const reads = [cache.read(),cache.read()];
  await settle();
  cache.invalidate();
  release("old");
  for (const r of await Promise.all(reads)) assert.equal(r.index,"new");
  assert.equal(calls,2);
});

test("a failing refresh backs off and never serves candidates past the hard limit",async () => {
  let now = 0, online = true, calls = 0;
  const cache = searchCache(() => {
    calls++;
    if (!online) throw Error("offline");
    return "valid";
  },() => now);
  await cache.warm();
  online = false;
  now = 119000;
  assert.equal((await cache.read()).stale,true);
  await settle();
  now += 1500;
  await assert.rejects(cache.read(),/cooling down/);
  assert.equal(calls,2);
  now += 5100;
  await assert.rejects(cache.read(),/offline/);
  online = true;
  now += 5100;
  assert.equal((await cache.read()).stale,false);
});

test("reused suggestions check live visibility, descriptions and price before returning", async t => {
  const Product = require("../models/Product");
  const {visible} = require("../utils/partner/storeVisibility");
  const {suggestions, invalidate} = require("../utils/publicSearch");
  invalidate();
  t.after(invalidate);
  let now = Date.now(), reads = 0;
  t.mock.method(Date,"now",() => now);
  const item = {_id:"abc",name:"Black shirt",brand:"Test",category:"Apparel",price:599,
    sizes:["S"],colors:["Black"],stock:1,variants:{Black:{S:1}},isActive:true};
  let live = [item];
  t.mock.method(Product,"aggregate", pipeline => ({
    option: async () => {
      if (!pipeline[0].$match._id?.$in) return [item];
      assert.deepEqual(pipeline[0].$match,{...visible,_id:{$in:["abc"]}});
      assert.ok(pipeline[1].$project.description);
      reads++;
      return live;
    },
  }));
  const timing = {};
  const first = await suggestions("shirt",timing);
  assert.equal(first.matches[0].price,599);
  assert.ok(timing.index>=0 && timing.cards>=0);
  live = [{...item,price:699}];
  assert.equal((await suggestions("shirt")).matches[0].price,699);
  live = [];
  assert.deepEqual((await suggestions("shirt")).brands,[]);
  now += 18000;
  live = [{...item,brand:"Current"}];
  assert.deepEqual((await suggestions("shirt")).brands,["Current"]);
  live = [];
  const last = await suggestions("shirt");
  assert.deepEqual(last.matches,[]);
  assert.deepEqual(last.brands,[]);
  assert.deepEqual(last.categories,[]);
  assert.equal(reads,5);
  await settle();
});

test("partner writes retain candidate IDs during refresh and flag changed metadata",async () => {
  let now = 0, calls = 0;
  const cache = searchCache(() => ++calls,() => now);
  await cache.warm();
  for (let n=0;n<100;n++) cache.markChanged();
  assert.deepEqual(await cache.read(),{index:1,stale:true});
  assert.equal(calls,1);
  now = 5000;
  assert.deepEqual(await cache.read(),{index:1,stale:true});
  await settle();
  assert.deepEqual(await cache.read(),{index:2,stale:false});
});

test("only four live cards are needed unless a leading result becomes hidden", async t => {
  const Product = require("../models/Product");
  const {suggestions, invalidate, markChanged} = require("../utils/publicSearch");
  invalidate();
  t.after(invalidate);
  const rows = Array.from({length:12},(_,i) => ({
    _id:String(i),name:"Blue shirt",brand:"Test",category:"Apparel",price:599,
    sizes:["S"],colors:["Blue"],stock:1,variants:{Blue:{S:1}},isActive:true,
  }));
  const reads = [];
  let hide = false;
  t.mock.method(Product,"aggregate", pipeline => ({
    option: async () => {
      const ids = pipeline[0].$match._id?.$in;
      if (!ids) return rows;
      reads.push(ids);
      return rows.filter(item => ids.includes(item._id) && (!hide || item._id !== reads[0][0]));
    },
  }));
  assert.equal((await suggestions("shirt")).matches.length,4);
  assert.deepEqual(reads.map(ids => ids.length),[4]);
  hide = true;
  markChanged();
  const result = await suggestions("shirt");
  assert.equal(result.matches.length,4);
  assert.ok(!result.matches.some(r => r.product.id === reads[0][0]));
  assert.deepEqual(reads.map(ids => ids.length),[4,4,8]);
});
