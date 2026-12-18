"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { spawnSync } = require("node:child_process");
const { check, build } = require("../scripts/merchant-seller.cjs");

process.env.SITE_URL = "https://www.gymdrobe.com";
const time = Date.parse("2026-01-01T10:00:00Z");
const target = "222222";
function fixture() {
  const variant = { productId: "abcde1234567890123456789", color: "Dark Blue", sizeSelection: "M",
    sellerId: "private-fake-seller" };
  const detail = { ...variant, checkedAt: new Date(time).toISOString() };
  const photo = "https://cdn.gymdrobe.com/test-only.png";
  return {
    status: "APPROVED_FOR_DRAFT",
    account: { marketplaceMcaId: "111111", subaccountId: target, subaccountType:"single-seller",
      verified:true, invoicingSellerId:variant.sellerId, invoicingSellerName:"Private Fake Vendor",
      supplierInvoicesCustomer:true, domainVerified:true, freeListingsOnlyVerified:true,
      indiaShippingZonesVerified:true, returnsPolicyVerified:true },
    items: [{
      ...variant, approved:true, subaccountId:target, title:"Test & training tee", brand:"Fixture",
      description:"Fictional product", ageGroup:"adult", gender:"unisex", merchantSize:"M",
      condition:"new", gtin:"", noGtinAssigned:true, mpn:"TEST-ONLY",
      pricePaise:12300, taxInclusive:true, currency:"INR", listingRights:true, mediaRights:true,
      imageUrl:photo, approvedImageUrl:photo, imageVerified:true,
      link:"https://www.gymdrobe.com/product/" + variant.productId + "?size=M&colour=Dark+Blue",
      inventory: { ...detail, quantity:2, confirmed:true, fulfillmentReady:true, dispatchConfirmed:true },
      checkout: { ...detail, unitPaise:12300, currency:"INR", pincode:"110001", shippingPaise:1000,
        extraFeesPaise:0, totalPaise:13300, postalLookupVerified:true, prepaidAvailable:true,
        cashOnDelivery:false, checkoutVerified:true, selectedLinkVerified:true },
      shippingRule: { accountVerified:true, pincode:"110001", currency:"INR", shippingPaise:1000 },
    }],
  };
}

function rejected(change) {
  const data = fixture();
  change(data.items[0], data);
  assert.ok(check(data,target,time).length);
  assert.throws(() => build(data,target,time), /HOLD/);
}

test("single seller XML contains only public fields, with item price distinct from shipping", () => {
  const xml = build(fixture(),target,time);
  assert.match(xml, /<g:price>123.00 INR</);
  assert.match(xml, /size=M&amp;colour=Dark\+Blue/);
  assert.match(xml, /Test &amp; training/);
  assert.match(xml, /<g:excluded_destination>Shopping_ads</);
  assert.doesNotMatch(xml, /private-fake-seller|Private Fake Vendor|222222|110001|external_seller_id|shipping|133.00 INR/);
});

test("no size query when a verified one-size product only has a colour selector", () => {
  const file = fixture();
  const item = file.items[0];
  item.sizeSelection = item.inventory.sizeSelection = item.checkout.sizeSelection = "";
  item.link = item.link.replace("size=M&", "");
  item.merchantSize = "One Size";
  item.noGtinAssigned = false;
  item.gtin = "4006381333931";
  const xml = build(file,target,time);
  assert.match(xml, /<g:size>One Size</);
  assert.match(xml, /<g:gtin>4006381333931</);
  assert.doesNotMatch(xml, /size=M/);
});

test("blocks wrong target, seller, account mode and unpaid listing settings", () => {
  assert.throws(() => build(fixture(),"333333",time), /HOLD/);
  for (const value of [{ verified:false }, { subaccountType:"multi-seller" }, { marketplaceMcaId:target },
    { invoicingSellerId:"someone else" }, { freeListingsOnlyVerified:false }, { domainVerified:false },
    { indiaShippingZonesVerified:false }, { returnsPolicyVerified:false }])
    rejected((_, file) => Object.assign(file.account,value));
  rejected((_, file) => file.status = "HOLD");
  rejected(item => item.subaccountId = "333333");
  rejected((item,file) => file.items.push({ ...item, sellerId:"other" }));
  rejected((item,file) => file.items.push(item));
});

test("requires the same seller and exact selected variant in both evidence sources", () => {
  for (const key of ["inventory","checkout"])
    for (const change of [{ productId:"other" }, { sellerId:"someone else" }, { color:"Green" },
      { sizeSelection:"L" }, { checkedAt:"" }, { checkedAt:new Date(time + 1).toISOString() },
      { checkedAt:new Date(time - 900001).toISOString() }])
      rejected(item => Object.assign(item[key],change));
  rejected(item => item.link = item.link.replace("Dark+Blue","Green"));
  rejected(item => item.link = item.link.replace("www.gymdrobe.com","different.invalid"));
});

test("requires counted inventory, dispatch proof and approved media", () => {
  for (const change of [{ quantity:0 }, { quantity:1.5 }, { confirmed:false }, { fulfillmentReady:false },
    { dispatchConfirmed:false }]) rejected(item => Object.assign(item.inventory,change));
  for (const change of [{ approved:false }, { listingRights:false }, { mediaRights:false }, { imageVerified:false },
    { approvedImageUrl:"" }, { noGtinAssigned:false }, { mpn:"" }, { gtin:"00000000" }, { ageGroup:"" },
    { merchantSize:"L" }, { taxInclusive:false }]) rejected(item => Object.assign(item,change));
  rejected(item => item.imageUrl = item.approvedImageUrl = "https://cdn.gymdrobe.com/x.png?token=private");
});

test("blocks unmatched totals, fees, currency, pincode, payment methods and shipping rules", () => {
  for (const change of [{ currency:"USD" }, { unitPaise:12301 }, { shippingPaise:null }, { extraFeesPaise:1 },
    { totalPaise:13301 }, { prepaidAvailable:false }, { postalLookupVerified:false }, { selectedLinkVerified:false },
    { checkoutVerified:false }]) rejected(item => Object.assign(item.checkout,change));
  for (const change of [{ accountVerified:false }, { currency:"USD" }, { pincode:"110002" }, { shippingPaise:0 }])
    rejected(item => Object.assign(item.shippingRule,change));
});

test("private HOLD validation exits before writing any feed, even when draft is requested", t => {
  const dir = fs.mkdtempSync(join(tmpdir(),"seller-test-"));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file = fixture();
  file.status = "HOLD";
  fs.writeFileSync(join(dir,"test.json"),JSON.stringify(file));
  const result = spawnSync(process.execPath, [require.resolve("../scripts/merchant-seller.cjs"),
    "draft","test.json",target,"test.xml"],{ cwd:dir,encoding:"utf8" });
  assert.equal(result.status,1);
  assert.match(result.stderr,/HOLD/);
  assert.equal(fs.existsSync(join(dir,"test.xml")),false);
});
