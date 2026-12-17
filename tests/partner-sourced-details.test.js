"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {shopify,decodeRows} = require("../utils/partner/adapters");
const {capture} = require("../utils/partner/identityReview");
const source = {origin:"https://shop.example",platform:"shopify",currency:"INR"};
const product = {id:123,handle:"tee",title:"Test shirt",country_of_origin:"India",
  metafields:{nodes:[{key:"style_code",value:"S-01"},{key:"material",value:"Cotton"}]},
  variants:[{id:1234,sku:"A",price:"300",batch_number:"B12",compare_at_price:"500"}]};
test("keeps brand labels at product and variant scope, retaining a comparison separately", () => {
  const row=shopify(product,source);
  assert.equal(row.countryOfOrigin,"India");
  assert.equal(row.material,"Cotton");
  assert.equal(row.styleCode,"S-01");
  assert.equal(row.variants[0].batchNumber,"B12");
  assert.equal(row.batchNumber,undefined);
  assert.equal(row.variants[0].mrp,undefined);
  assert.equal(row.variants[0].compareAtPrice,"500");
  const {rows} = decodeRows(Buffer.from(JSON.stringify({products:[{net_weight:"500 g",variants:[{serving_size:"25 g"}]}]})),"application/json");
  assert.equal(rows[0].weight,"500 g");
  assert.equal(rows[0].variants[0].servingSize,"25 g");
});
test("quarantine never copies an unsafe URL, price or secret into an identity card",()=>{
  const e=Error("SKU reused by a different source product. Review identity before merging.");
  const raw=shopify(product,source);
  const review=capture(e,raw,source);
  assert.equal(review.variants[0].id,1234);
  assert.equal(review.variants[0].sku,"A");
  assert.equal(review.variants[0].sourcePrice,undefined);
  assert.equal(capture(e,{...raw,url:raw.url+"?token=hidden"},source),null);
  assert.equal(capture(Error("other"),raw,source),null);
});
