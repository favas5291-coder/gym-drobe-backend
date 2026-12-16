"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { shopify } = require("../utils/partner/adapters");
const { stats, resolve } = require("../utils/partner/mrp");
const { extract, verifyLive } = require("../utils/partner/pageMrp");
const { normalized } = require("../utils/partner/product");

const source = {
  platform: "shopify", origin: "https://catalogue-scope.example", currency: "INR",
  repairEnabled: true, dispatchConfirmed: true, statusSales: true, priceMode: "smart99",
  mrpRequired: true, syncStock: true, syncPrice: true,
};
const label = "Maximum Retail Price for all sizes and colours: ₹1,599 incl. of all taxes";
function row(description = "") {
  return shopify({
    id: 37, title: "Training Leggings", product_type: "Leggings", vendor: "Supplier",
    handle: "training-leggings", body_html: description,
    images: [{ src: source.origin + "/training.jpg" }],
    options: [{ name: "Colour" }, { name: "Size" }],
    variants: [
      { id: 11, sku: "A11", option1: "Black", option2: "S", price: "1099", available: true },
      { id: 12, sku: "A12", option1: "Black", option2: "M", price: "1199", available: false },
    ],
  }, source);
}

test("a scoped product declaration can cover distinct sale prices and never restores sold-out stock", () => {
  const item = row("<p><strong>MRP (all colours &amp; sizes):</strong> ₹1,599</p>");
  assert.equal(stats(item, source).verified, true);
  const { fields } = normalized(item, source);
  assert.deepEqual(fields.variantPrices.map(v => [v.mrpUnitAmount, v.customerUnitAmount]),
    [[159900, 119900], [159900, 129900]]);
  assert.deepEqual(fields.availabilityOptions.map(v => v.remaining), [1, 0]);
  item.variants[0].mrp = 2000;
  assert.equal(resolve(item, source).variants[0].mrp, 1599);
  item.variants[1].mrp = 1199;
  assert.throws(() => normalized(item, source), /exceeds/);
  assert.equal(stats(row("MRP for all variants: INR 1599"), source).verified, true);
  assert.equal(stats(row(label), source).verified, true);
});

test("reject incomplete scope, ambiguous descriptions and missing or duplicate identity", () => {
  for (const text of [
    "MRP: ₹1,599", "MRP (all sizes): ₹1,599", "MRP (all colours): ₹1,599",
    "MRP (all variants): USD 1599", "MRP (all variants): 1599",
    label + "<br>Except Black", "<p>For members only</p><p>" + label + "</p>",
    "<p>" + label + "</p><del>Excludes S</del>", "<div hidden>" + label + "</div>",
    label + " with coupon", label + "\n" + label,
  ]) assert.equal(stats(row(text), source).missing, 2, text);
  for (const patch of [
    { sku: "" }, { id: 11 }, { id: 0 }, { id: {} }, { id: " " },
    { sku: "a11" }, { conditionalPrice: true },
  ]) {
    const product = row(label);
    Object.assign(product.variants[1], patch);
    assert.equal(stats(product, source).missing, 2);
  }
});

function group() {
  const product = row();
  return {
    "@type": "ProductGroup", url: product.url, productGroupID: String(product.id),
    description: label, hasVariant: product.variants.map(v => ({
      "@type": "Product", sku: v.sku, size: v.size, color: v.color,
      url: product.url + "?variant=" + v.id,
      offers: { "@type": "Offer", price: v.sourcePrice, priceCurrency: "INR" },
    })),
  };
}
const html = (...nodes) => '<script type="application/ld+json">' + JSON.stringify({
  "@context": "https://schema.org", "@graph": nodes,
}) + "</script>";

test("only a single complete group with independently matched INR offers can cover the whole product", () => {
  const valid = group();
  const read = (...nodes) => extract(html(...nodes), row());
  assert.deepEqual(read(valid).values, [["11", 1599], ["12", 1599]]);
  for (const patch of [
    { sku: "A11" }, { productGroupID: 38 }, { eligibleRegion: "US" }, { priceCurrency: "EUR" },
    { validForMemberTier: "Silver" }, { validThrough: "2021-01-01" }, { requiresCoupon: true },
    { description: "MRP: ₹1599", mrp: 1599 },
    { hasVariant: [valid.hasVariant[0], valid.hasVariant[0]] },
  ]) assert.deepEqual(read({ ...valid, ...patch }).values, []);
  for (const patch of [
    { price: "1299" }, { sku: "A10" }, { priceCurrency: "USD" }, { size: "L" },
    { eligibleRegion: "US" }, { priceValidUntil: "2000-01-01" }, { currency_code: "USD" },
  ]) {
    const node = group();
    Object.assign(node.hasVariant[1].offers, patch);
    assert.deepEqual(read(node).values, []);
  }
  const part = index => ({ ...valid, hasVariant: [valid.hasVariant[index]] });
  const conditional = group();
  conditional.hasVariant[0].eligibleCustomerType = "Members";
  assert.deepEqual(read(conditional).values, []);
  const split = read(part(0), part(1));
  assert.deepEqual(split.values, []);
  assert.deepEqual(split.matches, ["11", "12"]);
  assert.deepEqual(read({ ...valid, mrp: 1500 }).conflicts, ["11", "12"]);
  assert.deepEqual(read(valid, { ...valid, description: label.replace("599", "699") }).conflicts, ["11", "12"]);
  const different = group();
  different.hasVariant[0].offers.mrp = 1399;
  const result = read(different);
  assert.deepEqual(result.conflicts, ["11"]);
  assert.deepEqual(result.values, [["12", 1599]]);
});

test("a removed group ceiling fails the normal prepayment verification", async () => {
  const product = row();
  product.pageMrp = extract(html(group()), product);
  assert.equal(stats(product, source).verified, true);
  const current = row();
  await verifyLive(current, source, { source: product }, async (_, url) => ({
    url, buffer: Buffer.from(url.endsWith("/robots.txt") ? "User-agent: *\nAllow: /" :
      html({ ...group(), description: "" })),
  }));
  assert.equal(stats(current, source).missing, 2);
});
