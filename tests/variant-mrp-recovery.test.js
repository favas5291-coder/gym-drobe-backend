"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { metadata, resolve, stats, exempt } = require("../utils/partner/mrp");
const { extract } = require("../utils/partner/pageMrp");
const { normalize, match, index, decode } = require("../utils/partner/mrpFeed");

// Real-world size and price pattern with synthetic identities and test MRPs.
const origin = "https://partner.example";
const path = "/products/flagship-trackpants-womens";
const link = (id) => origin + path + "?variant=" + id +
  "&country=IN&currency=INR&utm_source=google&utm_medium=product_sync";
const raw = {
  id: 21, url: origin + path, currency: "INR",
  variants: ["S", "M", "L", "XL"].map((size, i) => ({
    id: 101 + i, color: "Black", size, sku: "BLACK-" + size,
    sourcePrice: "799.00", availability: i > 1,
  })),
};
const now = Date.now();
const source = {
  origin, platform: "shopify", currency: "INR",
  mrpPolicy: {
    mode: "feed", scope: "all", evidence: "Test approved supplier list",
    confirmedAt: now - 1, until: now + 60000,
  },
};
const row = (data) => normalize(data, origin, false, source.platform);
const resolved = (c) => resolve(raw, c, now).variants.map((v) => v.mrp);

test("official variant links in an approved MRP feed recover exactly one matched option", () => {
  const csv = "Product URL,Variant URL,MRP (INR)\n" + path + "," + link(103) + ",1199";
  const rows = decode(Buffer.from(csv), "text/csv").map(row);
  const c = { ...source, mrpBook: index(rows) };
  assert.deepEqual(resolved(c), [undefined, undefined, 1199, undefined]);
  assert.equal(stats(raw, c).missing, 3);
  assert.equal(stats(raw, { ...c, mrpPolicy: null }).verified, false);
  assert.equal(resolve(raw, c, source.mrpPolicy.until).variants[2].mrp, undefined);
  assert.equal(row({ url: link(103), price: "799", compare_at_price: 1199 }), null);
  assert.equal(row({ url: link(103), "MRP (USD)": "1199" }), null);
  assert.equal(row({ url: link(103), "MSRP (INR)": "1199" }), null);
  assert.throws(() => row({ url: link(103), mrp: 1199, "MRP (₹)": 1299 }), /Conflicting/);
  const nested = decode(Buffer.from(JSON.stringify({
    products: [{ id: 21, variants: [{ variant_url: link(104), maximumRetailPrice: 1299 }] }],
  })), "application/json");
  assert.deepEqual(resolved({ ...source, mrpBook: index(nested.map(row)) }),
    [undefined, undefined, undefined, 1299]);
  const complete = raw.variants.map((v) => row({ url: link(v.id), mrp: 1199 }));
  assert.equal(stats(raw, { ...source, mrpBook: index(complete) }).verified, true);
});

test("wrong origin, product, scope, SKU, currency or plan cannot qualify a sibling", () => {
  const data = { variantUrl: link(103), mrp: 1199 };
  for (const url of [
    link(103) + "&variant=104", link(103) + "&country=IN",
    link(103) + "&selling_plan=1", link(103).replace("INR", "USD"),
    link(103).replace("country=IN", "country=GB"), link(103).replace("partner", "other"),
    origin + path, link("xxx"),
  ]) assert.throws(() => row({ ...data, variantUrl: url }));
  assert.throws(() => row({ ...data, variantId: "104" }), /Conflicting/);
  assert.throws(() => row({ ...data, productUrl: "/products/other" }), /Conflicting/);
  const wrong = (extra) => match(index([row({ ...data, ...extra })]), raw, raw.variants[2], origin, "shopify");
  assert.throws(() => wrong({ sku: "BLACK-M" }), /Conflicting/);
  assert.throws(() => wrong({ variantUrl: link(103).replace(path, "/products/shoe") }), /Conflicting/);
  assert.throws(() => resolved({ ...source, mrpBook: index([row(data), row({ variantId: 103, mrp: 1199 })]) }), /ambiguous/);
  const bad = normalize({ ...data, variantId: 103, variantUrl: link(103) + "&coupon=TEST" }, origin, true, "shopify");
  const book = index([bad, row({ variantUrl: link(104), mrp: 1299 })]);
  assert.throws(() => match(book, raw, raw.variants[2], origin, "shopify"), /invalid/);
  assert.equal(match(book, raw, raw.variants[3], origin, "shopify"), 1299);
});

test("Shopify ID aliases are scoped to their resource, brand policy and validity", () => {
  const c = {
    ...source, mrpBook: index([row({ productId: 21, mrp: 999 })]),
    mrpPolicy: { ...source.mrpPolicy, scope: "variants", ids: ["gid://shopify/ProductVariant/103"] },
  };
  assert.deepEqual(resolved(c), [undefined, undefined, 999, undefined]);
  for (const extra of [
    { ids: ["gid://shopify/Product/103"] }, { until: now }, { evidence: "" },
  ]) assert.equal(stats(raw, { ...c, mrpPolicy: { ...c.mrpPolicy, ...extra } }).missing, 4);
  assert.equal(stats(raw, { ...c, platform: "woo" }).missing, 4);
  const rule = { ...source.mrpPolicy, scope: "products", ids: ["gid://shopify/Product/21"] };
  assert.equal(stats(raw, { ...c, mrpPolicy: rule }).verified, true);
  assert.equal(exempt({ ...c, mrpPolicy: { ...rule, mode: "exempt" } }, raw), false);
  const admin = { ...raw, variants: [
    { ...raw.variants[2], id: "gid://shopify/ProductVariant/103", compareAtPrice: 1199 },
  ] };
  const approved = { ...c, platform: "shopify-admin", mrpPolicy: {
    ...c.mrpPolicy, mode: "compare", ids: ["103"],
  } };
  assert.equal(resolve(admin, approved, now).variants[0].mrp, 1199);
  assert.equal(resolve(admin, source, now).variants[0].mrp, undefined);
});

test("Indian market URLs in JSON-LD still require an exact SKU, variant, price and MRP", () => {
  const read = (url, extra = {}) => {
    const doc = { "@type": "Product", sku: "BLACK-L", url,
      offers: { "@type": "Offer", url, price: 799, priceCurrency: "INR", ...extra } };
    return extract('<script type="application/ld+json">' + JSON.stringify(doc) + '</script>', raw);
  };
  assert.deepEqual(read(link(103), { mrp: 1199 }).values, [["103", 1199]]);
  assert.deepEqual(read(link(103), { compare_at_price: 1199 }).values, []);
  assert.deepEqual(read(link(103), { price: 699, mrp: 1199 }).conflicts, ["103"]);
  for (const url of [link(104), link(103).replace("partner", "other"),
    link(103).replace("INR", "USD"), link(103) + "&variant=104", link(103) + "&selling_plan=1"])
    assert.deepEqual(read(url, { mrp: 1199 }).values, []);
});

test("explicit GraphQL metafield edge declarations respect currency and exclude list prices", () => {
  const field = (key, currencyCode) => metadata({ metafields: { edges: [
    { node: { key, value: JSON.stringify({ amount: "1199", currencyCode }), type: "money" } },
  ] } });
  assert.equal(resolve(field("maximum_retail_price", "INR"), source).mrp, 1199);
  assert.equal(resolve(field("retail_price", "INR"), source).mrp, undefined);
  assert.throws(() => resolve(field("manufacturer_mrp", "USD"), source), /currency/);
  assert.throws(() => resolve({ mrp: { amount: "1199", currency_code: "USD" } }, source), /currency/);
  const member = { priceType: "MRP", price: 1199, validForMemberTier: "Gold" };
  assert.equal(resolve({ priceSpecification: member }, source).mrp, undefined);
});
