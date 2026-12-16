"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {selectable, review} = require("../scripts/qa/store-options.cjs");
const p = {_id:"012345678901234567890123", colors:["Blue"], sizes:["S","M"],
  price:999, variants:{Blue:{S:1,M:0}}, stock:1};

test("public audit respects exact stock, delivery and held selections and bounds one run", () => {
  assert.deepEqual(selectable([p]), [{id:p._id, quantity:1, selectedColor:"Blue", selectedSize:"S"}]);
  for (const restriction of [{catalogueOnly:true},{purchasable:false},{purchaseEligible:false},
    {delivery:{available:false}},{price:null}]) {
    assert.deepEqual(selectable([{...p,...restriction}]), []);
  }
  assert.equal(selectable(Array.from({length:125}, (_,i)=>({...p,_id:String(i)}))).length,100);
});

test("public audit only requests one non-reserving quote and stops on throttling",async()=>{
  const quote="https://example.invalid/api/payments/checkout/quote";
  let calls=0;
  await assert.rejects(review([p,p], quote, "673001", () => assert.fail(), async (url,options) => {
    calls++;
    assert.equal(url,quote);
    assert.equal(options.redirect,"error");
    assert.equal(options.method,"POST");
    assert.deepEqual(JSON.parse(options.body),{items:selectable([p]),pincode:"673001",
      deliveryMethod:"standard",paymentMethod:"razorpay"});
    return {status:429};
  },async()=>{}), /Stopping option checks on HTTP 429/);
  assert.equal(calls,1);
});
