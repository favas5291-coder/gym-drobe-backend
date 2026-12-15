"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { extract, enrichPrices, readCache } = require("../utils/partner/pageMrp");

const source = {
  platform: "shopify", origin: "https://official-scope.example", currency: "INR",
  mrpRequired: true, syncPrice: true, interval: 5,
};
const product = () => ({
  id: 45, currency: "INR", inventoryUrl: "/products/shorts.json",
  url: source.origin + "/products/shorts", optionNames: ["size", "colour"],
  variants: ["S", "M"].map((size, i) => ({
    id: 21 + i, sku: "shorts-" + size, size, color: "Black", sourcePrice: 1049,
  })),
});

function disclosure(body = "<p>MRP: ₹2,199</p>", variants = product().variants) {
  const picker = variants.map(v => ({
    id: v.id, sku: v.sku, price: 104900, option1: v.size, option2: v.color, product_id: 45,
  }));
  return `
    <meta property="og:price:currency" content="INR">
    <link rel="canonical" href="${product().url}">
    <main><div id="ProductInfoWrapper-45-template--01__main---MainSection">
      <script data-variant-picker-variants type="application/json">${JSON.stringify(picker)}</script>
      <details><summary>Manufacturer information</summary>${body}</details>
    </div></main>`;
}
const values = [["21", 2199], ["22", 2199]];

test("native manufacturer panels require an exact product and a complete INR picker", () => {
  for (const page of [
    disclosure(),
    disclosure("<table><tr><th>Maximum retail price</th>\n<td>₹2,199</td></tr></table>"),
    disclosure("<dl><dt>MRP:</dt><dd>₹2,199</dd></dl>"),
  ]) assert.deepEqual(extract(page, product()).values, values);

  for (const page of [
    disclosure().replace("Manufacturer information", "Shipping"),
    disclosure().replace("<details>", '<details aria-hidden="true">'),
    disclosure().replace("<p>", '<p style="visibility:hidden">'),
    disclosure().replace("shorts-M", "shorts-X"),
    disclosure().replace("104900", "100000"),
    disclosure().replace('"product_id":45', '"product_id":44'),
    disclosure().replace('"product_id":45', '"currency":"USD"'),
    disclosure().replace("INR", "USD"),
    disclosure().replace("/products/shorts", "/products/other"),
    disclosure(undefined, product().variants.slice(0, 1)),
    disclosure("<p>Size S</p><p>MRP: ₹2,199</p>"),
    disclosure("<p>MRP: ₹2,199</p><details><summary>M</summary>₹1,999</details>"),
    disclosure("<p>MRP: ₹2,199</p><p>MRP: ₹2,099</p>"),
    disclosure("<p>List price: ₹2,199</p>"),
  ]) assert.deepEqual(extract(page, product()).values, []);
});

const now = Date.parse("2026-12-15T09:00:00Z");
function group(overrides) {
  const row = product();
  const url = row.url + "?variant=21";
  const node = {
    "@type": "ProductGroup", productGroupID: "45", url: row.url,
    hasVariant: [{
      "@type": "Product", url, sku: "shorts-S", size: "S", color: "Black",
      offers: { "@type": "Offer", price: 1049, priceCurrency: "INR", mrp: 2199, url, ...overrides },
    }],
  };
  return extract('<script type="application/ld+json">' + JSON.stringify(node) + "</script>", row, now);
}

test("child offers must match the exact option and expire at the first deadline", () => {
  const early = "2026-12-15T10:00:00Z", late = "2026-12-15T11:00:00Z";
  const proof = group({ size: "S", colour: "Black", priceValidUntil: late, validThrough: early });
  assert.deepEqual(proof.values, [["21", 2199]]);
  assert.equal(proof.expires, Date.parse(early));
  assert.equal(group({ priceValidUntil: early, validThrough: late }).expires, Date.parse(early));
  for (const invalid of [
    { size: "M" }, { color: "White" }, { colour: "Red" }, { currency: "USD" },
    { priceValidUntil: late, validThrough: "2026-12-15T08:00:00Z" },
    { priceValidUntil: late, validThrough: "invalid" }, { validFrom: late },
  ]) {
    const rejected = group(invalid);
    assert.deepEqual(rejected.values, []);
    assert.deepEqual(rejected.matches, []);
  }
});

test("recheck older negative coverage once, keep live evidence and respect retry windows", async () => {
  const row = product();
  const old = extract("", row);
  delete old.manufacturerRevision;
  let calls = 0;
  const read = async (_source, url) => {
    if (url.endsWith("robots.txt")) return { buffer: Buffer.from("User-agent: *\nAllow: /") };
    calls++;
    return { url, buffer: Buffer.from(disclosure()) };
  };
  const refresh = (target, pageMrp) =>
    enrichPrices(source, [target], read, new Map([["45", { pageMrp }]]));
  await refresh(product(), { ...old, retryAfter: Date.now() + 60000 });
  await refresh(product(), extract("", product()));
  assert.equal(calls, 0);
  await refresh(row, old);
  assert.equal(calls, 1);
  assert.equal(row.pageMrp.version, 2);
  assert.equal(row.pageMrp.manufacturerRevision, 1);
  assert.deepEqual(row.pageMrp.values, values);
  delete row.pageMrp.manufacturerRevision;
  await refresh(product(), row.pageMrp);
  assert.equal(calls, 1);
  assert.deepEqual([...readCache(row, source)], values);
});
