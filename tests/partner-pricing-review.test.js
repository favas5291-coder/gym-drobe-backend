"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { offerQuote, contributionPaise } = require("../utils/partner/pricing");
const { comparison } = require("../utils/partner/offers");
const { reviewVariants, checkProtectedCeilings } = require("../utils/partner/pricingReview");

const rule = { priceMode:"smart99", currency:"INR", autoOffers:true };

test("all approved Smart ₹99 retail examples and paise boundaries round once", () => {
  for (const [sourcePrice, expected] of [
    [199,299],[249,399],[299,399],[349,499],[399,499],[450,599],
    [500,599],[500.01,699],[550,699],[599,699],[699,799],[799,899],
    [899,999],[999,1099],[1199,1299],[1299,1399],[1499,1599],
    [1699,1799],[1999,2099],[2499,2599],[2999,3099],[3999,4099],
  ]) {
    const variant = {sourcePrice};
    const q = offerQuote({}, variant, rule);
    assert.equal(q.sellingPaise, expected * 100);
    assert.ok(q.markupPaise >= 9900);
    assert.equal(q.profitPaise, null);
    assert.deepEqual(offerQuote({}, variant, rule), q);
  }
});

test("conditional discounts cannot become a source price or customer offer", () => {
  const item = { sourcePrice:1699, regularPrice:2199 };
  for (const gate of [{membersOnly:true},{requires_coupon:"true"},
     {eligibleQuantity:{minValue:2}}, {validForMemberTier:"gold"}]) {
    assert.throws(() => offerQuote(gate, item, rule), /unconditional/);
    assert.equal(comparison({}, {...gate,...item}, rule, 179900), null);
  }
  for (const price of [0, -100, 1799.99, NaN])
    assert.equal(comparison({}, item, rule, price), null);
  assert.equal(comparison({}, item, rule, 179900).percent,18);
});

test("net contribution includes allocated receipts and all known costs once", () => {
  const basis = {selling:179900,customerShipping:0,purchase:169900,
    shipping:4000,gatewayCharges:3600,tax:0,other:0};
  assert.equal(contributionPaise(basis),2400);
  assert.equal(contributionPaise({...basis,customerShipping:9900,tax:11,other:222}),12067);
  assert.equal(contributionPaise({...basis,other:3500}),-1100);
  assert.equal(contributionPaise({...basis,shipping:null}),null);
  assert.throws(()=>contributionPaise({...basis,tax:1.2}),/integer/);
  assert.throws(()=>contributionPaise({...basis,tax:-100}),/integer/);
  assert.throws(()=>contributionPaise({...basis,tax:Number.MAX_SAFE_INTEGER}),/range/);
});

const product = {variantPrices:[
  {color:"grey",size:"S",customerUnitAmount:59900},
  {color:"grey",size:"M",customerUnitAmount:69900},
]};
const raw = {variants:[
  {id:2, size:"M",color:"grey",sourcePrice:650},
  {id:1, size:"S",color:"grey",sourcePrice:500},
]};
const details = raw.variants.map(v => ({ ...v,...offerQuote({},v,rule) }));

test("monitor catches non-cheapest variant movements without repricing protected offers", () => {
  const prior = {variants:[raw.variants[1], {...raw.variants[0], sourcePrice:500}]};
  const data = {details,raw,prior,product,before:product};
  const {issues,risk} = reviewVariants(data);
  assert.equal(issues.length,1);
  assert.equal(issues[0].type,"large-price-change");
  assert.equal(risk,null);
  assert.deepEqual(reviewVariants({...data,prior:raw}).issues,[]);
  assert.equal(details[0].sellingPaise,79900);
  assert.equal(product.variantPrices[1].customerUnitAmount,69900);
  assert.throws(()=>checkProtectedCeilings(product,
    [{color:"grey",size:"M",mrpUnitAmount:69899}]),/exceeds the supplied MRP/);
  assert.doesNotThrow(()=>checkProtectedCeilings(product,
    [{color:"grey",size:"M",mrpUnitAmount:69900}]));
});

test("negative margins use the actual selling price and alert once while unchanged",()=>{
  const expenses = {supplierCost:650,shipping:30,gatewayCharges:20,tax:5};
  const data = {details:[details[0]],raw,prior:raw,product,before:product,overrides:{expenses}};
  assert.equal(offerQuote({}, raw.variants[0], rule, {expenses}).profitPaise,9400);
  const {issues,risk} = reviewVariants(data);
  assert.equal(risk,"net");
  assert.equal(issues[0].type,"margin-warning");
  assert.deepEqual(reviewVariants({...data,previousRisk:risk}).issues,[]);
  assert.equal(reviewVariants({...data,overrides:{}}).risk,null);
  assert.equal(reviewVariants({...data,overrides:{expenses:{supplierCost:800}}}).risk,"gross");
});

test("Shopify subscription-only and structured member offers retain their restriction", () => {
  const { shopify, structured } = require("../utils/partner/adapters");
  const data = shopify({id:1,handle:"x",variants:[{id:2,price:100,requires_selling_plan:true}]},
    { origin:"https://example.org",currency:"INR" });
  assert.throws(()=>offerQuote(data,data.variants[0],rule), {code:"CONDITIONAL_PRICE"});
  const [item] = structured('<script type="application/ld+json">{"@type":"Product","offers":{"price":"100","validForMemberTier":"VIP"}}</script>',"https://example.org/p");
  assert.throws(()=>offerQuote(item,item,rule), {code:"CONDITIONAL_PRICE"});
});
