"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { Listing } = require("../models/PartnerImport");
const { indexRows, matchListings, loadBatch } = require("../utils/partner/batch");
const { separate, localSkus } = require("../utils/partner/shopifySiblings");

const origin = "https://brand.example.com";
const source = { origin, platform:"shopify", repairEnabled:true, _id:new mongoose.Types.ObjectId() };
function item(id, suffix) {
  const path = "/products/zip-up" + suffix;
  return {id, name:"Zip up", brand:"Fixture", url:origin + path, inventoryUrl:path + ".json",
    variants:[{id:id*100,sku:"ABC1",size:"S"},{id:id*100+1,sku:"ABC2",size:"M"}]};
}
function saved(raw, keys) {
  return {connection:source._id, externalId:String(raw.id), canonical:raw.url,
    identityKeys:keys || ["sku:ABC1","sku:ABC2"], source:raw};
}
const first = item(1,""), second = item(2,"-women");
const existing = {...saved(first), publicationState:"published", overrides:{price:100}};
function attempt(raw, current = source, records = [existing]) {
  const entries = indexRows([raw],origin);
  matchListings(entries,separate([raw],entries,current,records));
  return entries[0];
}

test("separate exact Shopify siblings without inheriting existing price or publication", () => {
  const e = attempt(second);
  assert.equal(e.listing, undefined);
  assert.deepEqual(e.identityKeys,["shopify-variant:200","shopify-variant:201"]);
  assert.deepEqual(localSkus(second,{variantSkus:second.variants.slice(1)},e.separateSkus).map(v=>v.sku),["GD-SH-2-201"]);
  assert.equal(second.variants[1].sku,"ABC2");
  const sibling = saved(second,e.identityKeys);
  assert.equal(attempt(second,source,[existing,sibling]).listing,sibling);
  assert.equal(attempt(first).listing,existing);
  for (const changed of [{...second,id:3},item(2,"-changed"),{...second,variants:first.variants}])
    assert.throws(()=>attempt(changed,source,[existing,sibling]),/identity/);
});

test("no split on partial SKU sets, shared barcode, unstable ids, foreign URLs or ambiguous feeds", () => {
  for (const row of [item(3,"-another"),{...second,variants:first.variants},
    {...second,url:"https://wrong.example.com/products/zip-up-women"},
    {...second,variants:[second.variants[1]]}])
    assert.throws(()=>attempt(row),/Review|partner origin/);
  const tagged = raw => ({...raw,variants:raw.variants.map(v=>({...v,barcode:"111222333444"}))});
  assert.throws(()=>attempt(tagged(second),source,[saved(tagged(first))]),/Review/);
  for (const config of [{platform:"feed"},{repairEnabled:false},{mrpPolicy:{mode:"feed"}}])
    assert.equal(attempt(second,{...source,...config}).separateSkus,undefined);
});

const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("persist and reload both siblings with unique indexes and preserve source SKU", {skip:!port}, async t => {
  await mongoose.connect("mongodb://127.0.0.1:"+Number(port)+"/siblings_"+process.pid+"?directConnection=true");
  t.after(async()=>{await mongoose.connection.dropDatabase(); await mongoose.disconnect();});
  await Listing.init();
  await Listing.create(existing);
  await mongoose.connection.transaction(async session=>{
    const batch = await loadBatch([second],source,"prepare",session);
    assert(!batch.entries[0].listing);
    batch.pending.push(new Listing(saved(second,batch.entries[0].identityKeys)));
    await batch.flush();
  });
  for (const row of [first,second]) {
    const b = await loadBatch([row],source,"prepare",null);
    assert.equal(b.entries[0].listing.externalId,String(row.id));
    assert.equal(b.entries[0].listing.source.variants[0].sku,"ABC1");
  }
  assert.equal(await Listing.countDocuments(),2);
});

test("a shared additional size leaves existing local SKUs and historical options intact", () => {
  const old = item(3,"-active");
  old.variants = old.variants.map(v => ({...v, color:"Black"}));
  const other = item(4,"-classic");
  other.variants = other.variants.map(v => ({...v, color:"Black",sku:v.sku+"XL",size:v.size+"XL"}));
  const records = [saved(old),saved(other,other.variants.map(v => "sku:"+v.sku))];
  const extra = {...other.variants[0],id:304};
  const next = {...old,variants:[...old.variants,extra]};
  const entry = attempt(next,source,records);
  assert.equal(entry.listing,records[0]);
  assert.deepEqual(entry.identityKeys,["sku:ABC1","sku:ABC2","shopify-variant:304"]);
  assert.deepEqual(localSkus(next,{variantSkus:next.variants},entry.separateSkus).map(v=>v.sku),
    ["ABC1","ABC2","GD-SH-3-304"]);
  const again = attempt(next,source,[saved(next,entry.identityKeys),records[1]]);
  assert.deepEqual(again.identityKeys,entry.identityKeys);
  for (const change of [{id:400},{size:"S"},{color:"White"}]) {
    assert.throws(()=>attempt({...old,variants:[...old.variants,{...extra,...change}]},source,records),/Review/);
  }
});

test("copied SKUs can be replaced only on the same blocked sibling with matching stable IDs",()=>{
  const {identities,reconcileStock}=require("../utils/partner/variantLedger");
  const sibling = structuredClone(first), old = structuredClone(second);
  for (const row of [sibling,old]) for (const v of row.variants) v.color="Grey";
  const fresh=structuredClone(old);
  fresh.variants[0].sku="NEW1";
  const row={...saved(old,["shopify-variant:200","shopify-variant:201"]),publicationState:"blocked",
    mrpMissing:true,applied:{everPublished:false}};
  const run=(input= fresh,patch={},config={})=>attempt(input,{...source,...config},[saved(sibling),{...row,...patch}]);
  const result=run();
  assert.deepEqual(result.identityKeys,row.identityKeys);
  const previous={identities:identities(old)};
  const stock={variantPrices:fresh.variants,variants:{Grey:{S:0,M:0}}};
  const options={identities:identities(fresh)};
  assert.throws(()=>reconcileStock(stock,previous,{},options),/identity/);
  reconcileStock(stock,previous,{},{...options,correctedCopies:result.correctedCopies});
  for(const patch of [{applied:{everPublished:true}},{publicationState:"excluded"},{mrpMissing:false},{overrides:{price:199}}])
    assert.throws(()=>run(fresh,patch),/Review/);
  for(const change of [{size:"L"},{barcode:"999999"},{id:203},{color:"White"}]) {
    const wrong=structuredClone(fresh);
    Object.assign(wrong.variants[0],change);
    assert.throws(()=>run(wrong),/Review/);
  }
  assert.throws(()=>run(fresh,{},{repairEnabled:false}),/Review/);
});

test("matching colour and size runs on two Shopify products retain separate identities", () => {
  const india = {...source, currency:"INR"};
  const run = (id,handle,sizes) => {
    const row = item(id,handle);
    const path = "/products/"+handle;
    return {...row,url:origin+path,inventoryUrl:path+".json",currency:"INR",optionNames:["color","size"],
      variants:sizes.map((size,i)=>({id:id*100+i,sku:"TS-"+size,color:"Blue",size}))};
  };
  const one = run(1,"track-pants",["S","M","L","XL"]);
  const two = run(2,"trackpants-womens",["XS","S","M","L"]);
  const keep = raw=>saved(raw,raw.variants.map(v=>"sku:"+v.sku));
  for (const [a,b] of [[one,two],[two,one]]) {
    const original=keep(a);
    const next=attempt(b,india,[original]);
    assert.equal(next.listing,undefined);
    assert.deepEqual(next.identityKeys,b.variants.map(v=>"shopify-variant:"+v.id));
    const other=saved(b,next.identityKeys);
    assert.equal(attempt(b,india,[original,other]).listing,other);
    assert.equal(attempt(a,india,[original]).listing,original);
    assert.deepEqual(original,keep(a));
  }
  for (const patch of [{size:"XXS"},{color:"White"},{id:100},{sku:"TS-XXL"},{size:"XS"}]) {
    const changed = structuredClone(two);
    Object.assign(changed.variants[1],patch);
    assert.throws(()=>attempt(changed,india,[keep(one)]),/Review/);
  }
  for (const patch of [{brand:"Other"},{currency:"USD"},{optionNames:["pack","size"]},{id:one.id}])
    assert.throws(()=>attempt({...two,...patch},india,[keep(one)]),/Review/);
  assert.throws(()=>attempt(two,{...india,feed:true},[keep(one)]),/Review/);
  const conflicting=structuredClone(two);
  conflicting.variants[0].barcode="1234";
  one.variants[0].barcode="1234";
  assert.throws(()=>attempt(conflicting,india,[keep(one)]),/Review/);
});
