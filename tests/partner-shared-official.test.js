"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { decode, match, index, normalize } = require("../utils/partner/mrpFeed");
const { resolve } = require("../utils/partner/mrp");
const { extract } = require("../utils/partner/pageMrp");

const now = Date.now();
const origin = "https://official.example";
const source = {
  origin, platform: "shopify", currency: "INR",
  mrpPolicy: {
    mode: "feed", scope: "all", evidence: "Supplier confirmation for test",
    confirmedAt: now - 1, until: now + 30000,
  },
};
const product = {
  id: 501, url: origin + "/products/tee", inventoryUrl: "/products/tee.json",
  currency: "INR", optionNames: ["colour","size"],
  variants: ["S","M"].map((size,i)=>({
    id: 11+i, sku: "SHIRT-"+size, size, color:"Black", sourcePrice: 799+i*100,
  })),
};
const heading = "MRP for all variants (INR)";
const read = r => normalize(r, origin, false, "shopify");
const row = { "Product ID":"p_501", URL:product.url, Currency:"INR", [heading]: "1,099" };
const prices = (settings,time=now) => resolve(product, settings, time).variants.map(v=>v.mrp);

test("supplier-wide INR template accepts partial sheets and binds to product, policy and expiry", () => {
  const csv = "Product ID,URL,Currency," + heading + "\r\np_501," + product.url +
    ',INR,"1,099"\r\np_502,,INR,';
  const [declared,missing] = decode(Buffer.from(csv),"text/csv").map(read);
  assert.equal(missing, null);
  assert.deepEqual(declared, read(row));
  assert.equal(declared.primary, "product");
  const c = {...source,mrpBook:index([declared])};
  assert.deepEqual(prices(c), [1099,1099]);
  assert.deepEqual(prices(c,c.mrpPolicy.until), [undefined,undefined]);
  assert.deepEqual(prices({...c,mrpPolicy:{...c.mrpPolicy,scope:"variants",ids:["12"]}}), [undefined,1099]);
  assert.equal(match(c.mrpBook,{...product,id:502},product.variants[0],origin,"shopify"),undefined);
  assert.throws(()=>prices({...source,mrpBook:index([read({...row,URL:"/products/shorts"})])}),/Conflicting/);
  assert.throws(()=>prices({...source,mrpBook:index([declared,declared])}),/ambiguous/);
});

test("broad declaration cannot silently wrap a variant, conditions, another currency or a comparison price", () => {
  for (const patch of [
    {URL:""},{URL:undefined},{SKU:"SHIRT-S"},{Colour:"Black"},{Size:"S"},{URL:product.url+"?variant=11"},
    {Except:"M"},{Expiry:"expired"},{Currency:"USD"},{Currency:undefined},
    {"Product ID":""},{"Product ID":"p_0"},{MRP:1099},{[heading]:{amount:1099}},
    {[heading]:"1099 for S"},{[heading]:"0"},
  ]) assert.throws(()=>read({...row,...patch}));
  assert.equal(read({...row,[heading]:"",compare_at_price:"1099"}), null);
  assert.deepEqual(prices({...source,mrpBook:index([])}), [undefined,undefined]);
});

const property = {
  "@type":"PropertyValue",name:"Maximum retail price (incl. all taxes) for all sizes and colours",
  value:"1,099", unitText:"INR",
};
const group = {
  "@type":"ProductGroup", productGroupID:"501", url:product.url,
  hasVariant:product.variants.map(v=>({
    "@type":"Product", sku:v.sku, color:v.color, size:v.size, url:product.url+"?variant="+v.id,
    offers:{"@type":"Offer", price:v.sourcePrice, priceCurrency:"INR"},
  })),
};
const inspect = (additionalProperty, extra={}) => extract(
  '<script type="application/ld+json">'+JSON.stringify({...group,additionalProperty,...extra})+'</script>',
  product,now,true,
);
test("an expressly scoped manufacturer PropertyValue applies only to an exact complete group", () => {
  const expected = [["11",1099],["12",1099]];
  assert.deepEqual(inspect(property).values,expected);
  assert.deepEqual(inspect({...property,name:"MRP (all variants) inclusive of all taxes",
    unitText:undefined, value:"₹1099"}).values,expected);
  for (const patch of [
    {name:"MRP"},{name:"MRP (all sizes)"},{name:"List price for all variants"},
    {eligibleRegion:"US"},{priceCurrency:"USD"},{unitText:undefined},
    {value:"1099 except S"},{value:"₹1099<script>ignore</script>"},{validFrom:"2099-01-01"},
    {requiresCoupon:true},{sku:"SHIRT-S"},{name:"MRP for all variants<br>Except M"},
  ]) assert.deepEqual(inspect({...property,...patch}).values,[]);
  assert.deepEqual(inspect(property,{hasVariant:group.hasVariant.slice(0,1)}).values,[]);
  assert.deepEqual(inspect(property,{productGroupID:"999"}).values,[]);
  assert.deepEqual(inspect([property,{...property,value:1199}]).conflicts,["11","12"]);
  assert.deepEqual(inspect(property,{description:"MRP for all variants: ₹1199"}).conflicts,["11","12"]);
});
