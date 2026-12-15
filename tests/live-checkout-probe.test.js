"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {checkLavender, inspectQuote, allowed, chooseProduct} = require("../scripts/qa/live-checkout.cjs");

const ids = [46202429636655, 46202429669423, 46202429702191, 46202429734959];
const productId = "6b1e3a036d59792a103b2a3c";
const quote = "https://gym-drobe-backend.onrender.com/api/payments/checkout/quote";
const origin = "https://coitonic.com/products/easy-move-leggings";
const hold = {success: false, code: "PRODUCT_UNAVAILABLE"};
const pass = () => ({
  success: true, quote: {
    checkoutPaymentAvailable: true, inventoryReserved: false,
    items: [{product: productId, selectedColor: "Lavender", selectedSize: "M", quantity: 1, price: 1199}],
    deliveryReview: {available: true, pincode: "673001", ready: true, courierCoverageConfirmed: false},
    pricing: {currency: "INR", subtotal: 1199, shipping: 99, totalAfterCoupon: 1199, finalTotal: 1298},
  },
});

function fixture({mismatch = false, stop = false, offline = false, ceiling = 1499, mismatchCurrency = false, conflict = false} = {}) {
  const pageReads = [], requests = [], events = [], diagnostics = [];
  const product = {
    id: 8479083561007, handle: "easy-move-leggings", title: "Leggings",
    options: [{name: "Size"}, {name: "Colour"}], images: [],
    variants: ["XS", "S", "M", "L"].map((size,i) => ({
      id: ids[i], sku: "EML229210" + (i + 1), option1: size, option2: "Lavender",
      price: "1099.00", compare_at_price: "1899.00", available: true,
    })),
  };
  const ajax = {id: product.id, variants: product.variants.map(v => ({...v, price: 109900}))};
  if (mismatchCurrency) ajax.variants[0].currency = "USD";
  if (conflict) product.variants[2].mrp = 1299;
  if (mismatch) ajax.variants[0].sku = "another-sku";
  const schema = product.variants.map(v => ({
    "@type": "Product", sku: v.sku, color: v.option2, size: v.option1,
    url: origin + "?variant=" + v.id, ...(v.option1 === "M" ? {mrp: ceiling} : {}),
    offers: {"@type": "Offer", price: 1099, priceCurrency: "INR"},
  }));
  const html = '<script type="application/ld+json">' + JSON.stringify(schema) + '</script>';
  const run = () => checkLavender({
    pause: async () => {},
    log: (key, data) => {
      if (key === "LIVE_LAVENDER") events.push(JSON.parse(data));
      else diagnostics.push(key);
    },
    readPage: async (source, url) => {
      assert.equal(source.credential, undefined);
      pageReads.push(url);
      if (offline) throw Object.assign(Error("private error"), {code: "ROBOTS_DENIED"});
      const text = url === origin ? html : JSON.stringify(url.endsWith(".js") ? ajax : {product});
      return {url, buffer: Buffer.from(text)};
    },
    request: async (url, options) => {
      assert.equal(url, quote);
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      const {items, pincode} = JSON.parse(options.body);
      assert.equal(pincode, "673001");
      assert.equal(items.length, 1);
      assert.equal(items[0].id, productId);
      assert.equal(items[0].quantity, 1);
      assert.equal(items[0].selectedColor, "Lavender");
      requests.push(items[0].selectedSize);
      if (stop) return {status: 429};
      const ok = items[0].selectedSize === "M";
      return {status: ok ? 200 : 409, json: async () => ok ? pass() : hold};
    },
  });
  return {run, pageReads, requests, events, diagnostics};
}

test("all four exact Lavender options reach a non-reserving quote, only M has explicit evidence", async () => {
  const probe = fixture();
  assert.deepEqual(await probe.run(), []);
  assert.deepEqual(probe.pageReads, [origin, origin + ".json", origin + ".js"]);
  assert.deepEqual(probe.requests, ["M", "XS", "S", "L"]);
  assert.deepEqual(probe.events.map(v => v.evidence),
    ["explicit-mrp", "no-explicit-mrp", "no-explicit-mrp", "no-explicit-mrp"]);
  assert.equal(probe.events[0].mrpPaise, 149900);
  assert.equal(probe.events[0].smartRetailPaise, 119900);
  assert.equal(probe.events[0].total, 1298);
  assert.equal(probe.events[0].courierConfirmed, false);
  assert.equal(probe.events[0].sku, "EML2292103");
  assert.ok(probe.events.slice(1).every(v => !v.ready && v.code === hold.code));
  assert.ok(probe.events.every(v => v.submitted === false));
});

test("policy denials and mismatched IDs stay unknown, independent public quotes continue", async () => {
  const denied = fixture({offline: true});
  assert.deepEqual(await denied.run(), []);
  assert.equal(denied.pageReads.length, 1);
  assert.ok(denied.events.every(v => v.evidence === "unknown" && v.reason === "policy"));
  assert.doesNotMatch(JSON.stringify(denied), /private error/);
  const mismatched = fixture({mismatch: true});
  await mismatched.run();
  assert.equal(mismatched.events[1].reason, "variant-mismatch");
  assert.equal(mismatched.events[0].evidence, "explicit-mrp");
});

test("foreign currency and contradictory official MRPs need review independently", async () => {
  const probe = fixture({mismatchCurrency:true, conflict:true});
  await probe.run();
  assert.equal(probe.events[0].reason, "conflicting-declarations");
  assert.equal(probe.events[1].reason, "currency-mismatch");
  assert.equal(probe.events[2].evidence, "no-explicit-mrp");
});

test("rate limits stop subsequent quote requests, and a price above an explicit MRP fails the probe", async () => {
  const probe = fixture({stop: true});
  await assert.rejects(probe.run(), /429/);
  assert.equal(probe.requests.length, 1);
  const invalid = fixture({ceiling: 1100});
  assert.deepEqual(await invalid.run(), ["EML2292103"]);
});

test("reject malformed results, hidden reservations, stale variant substitutions and total drift", () => {
  assert.throws(() => inspectQuote(409, {success:false,code:"OTHER"}, "M"));
  assert.throws(() => inspectQuote(200, pass(), "XS"));
  for (const change of [q => q.inventoryReserved = true, q => q.items[0].selectedColor = "Grey",
    q => q.pricing.finalTotal++, q => q.deliveryReview.available = false]) {
    const body = pass();
    change(body.quote);
    assert.throws(() => inspectQuote(200, body, "M"));
  }
});

test("a stock probe skips unavailable sizes and consumed single-unit allowances", () => {
  const {sampleOption} = require("../scripts/qa/live-checkout.cjs");
  const p = {_id: "cap", colors: ["Blue", "Red"], stock: 0, availabilityOptions: [
    {color:"Blue", size:"", available:true, remaining:0},
    {color:"Red", size:"", available:true, remaining:1},
  ]};
  assert.equal(sampleOption(p).selectedColor, "Red");
  p.availabilityOptions[1].remaining = 0;
  assert.equal(sampleOption(p), null);
  assert.equal(sampleOption({_id:"shirt", sizes:["S", "M"], stock:1,
    variants:{S:0, M:1}}).selectedSize, "M");
});
test("browser permits only the preview POST for one item at the test PIN and prefers the cap", () => {
  const cap = {_id: "6b1e3ab16d59792a103b2b08", price: 499, stockStatus: "in-stock"};
  assert.equal(chooseProduct([{...cap, _id: productId}, cap]), cap);
  const req = (url, quantity=1) => ({url: () => url, method: () => "POST",
    postDataJSON: () => ({items:[{id: cap._id, quantity}], pincode:"673001"})});
  assert.equal(allowed(req(quote), cap._id), true);
  assert.equal(allowed(req(quote, 2), cap._id), false);
  assert.equal(allowed(req(quote), productId), false);
  assert.equal(allowed(req(quote.replace("checkout/quote", "create-order")), cap._id), false);
  assert.equal(allowed(req(quote.replace("checkout/quote", "guest-session")), cap._id), false);
});
