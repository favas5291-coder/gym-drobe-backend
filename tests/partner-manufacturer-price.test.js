"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { shopify } = require("../utils/partner/adapters");
const {
  extract,
  verifyLive,
  enrichPrices,
} = require("../utils/partner/pageMrp");
const { normalized } = require("../utils/partner/product");
const { stats } = require("../utils/partner/mrp");
const source = {
  platform: "shopify",
  origin: "https://shop.example",
  currency: "INR",
  priceMode: "smart99",
  repairEnabled: true,
  statusSales: true,
  syncPrice: true,
  mrpRequired: true,
  dispatchConfirmed: true,
};
const variants = ["S", "M"].map((size, i) => ({
  id: 21 + i,
  sku: "shorts-" + size,
  option1: size,
  available: true,
  price: "1049.00",
}));
const product = () =>
  shopify(
    {
      id: 45,
      title: "Training Shorts",
      product_type: "Shorts",
      vendor: "Training",
      images: [{ src: source.origin + "/grey.jpg" }],
      handle: "shorts",
      options: [{ name: "Size" }],
      variants,
    },
    source,
  );
const html = (label = "MRP:</b>2199", items = variants) => `
<meta property="og:price:currency" content="INR">
<link rel="canonical" href="https://shop.example/products/shorts">
<main><div id="ProductInfoWrapper-45-template--01__main---MainSection">
<script data-variant-picker-variants type="application/json">${JSON.stringify(items.map((v) => ({ ...v, price: 104900 })))}</script>
<accordeon-component><accordeon-btn>MANUFACTURED AND MARKETED BY</accordeon-btn>
<div data-accordeon-content><p>Manufacturer<br><b>${label}</br></p></div></accordeon-component>
</div></main>`;
test("canonical INR manufacturer panel releases only exact product options and keeps Smart 99", () => {
  const raw = product();
  raw.pageMrp = extract(html(), raw);
  assert.deepEqual(raw.pageMrp.values, [
    ["21", 2199],
    ["22", 2199],
  ]);
  assert.equal(stats(raw, source).verified, true);
  assert.equal(normalized(raw, source).fields.price, 1199);
  assert.equal(
    stats(
      { ...raw, variants: [{ ...raw.variants[0], sku: "different" }] },
      source,
    ).verified,
    false,
  );
});
test("a related, ambiguous, hidden or inconsistent disclosure cannot grant checkout", () => {
  for (const doc of [
    html().replace("Wrapper-45-", "Wrapper-451-"),
    html().replace("MainSection", "QuickView"),
    html().replace("example/products/shorts", "example/products/other"),
    html().replace("INR", "USD"),
    html().replace("INR", ""),
    html().replace("MANUFACTURED AND MARKETED BY", "Shipping"),
    html().replace("shorts-S", "wrong"),
    html().replace("104900", "134900"),
    html().replace('"option1":"M"', '"option1":"XL"'),
    html().replace("data-accordeon-content", "data-accordeon-content hidden"),
    html().replace("2199", "<del>2199</del>"),
    html().replace("<main>", "<template><main>") + "</template>",
    html(undefined, [variants[0]]),
    html(undefined, [variants[0], variants[0]]),
    html("MRP:</b>2199<br>MRP: 2499"),
    html("MRP:</b>$2199"),
    html("MRP:</b>2199 for size S"),
    html("List price:</b>2199"),
    html() + html(),
  ])
    assert.deepEqual(extract(doc, product()).values, []);
});
test("conflicting exact price declarations prevent activation", () => {
  const row = product();
  const offer = {
    "@type": "Product",
    sku: "shorts-S",
    url: row.url + "?variant=21",
    offers: { "@type": "Offer", priceCurrency: "INR", price: 1049, mrp: 1899 },
  };
  const evidence = extract(
    html() +
      '<script type="application/ld+json">' +
      JSON.stringify(offer) +
      "</script>",
    row,
  );
  assert.deepEqual(evidence.conflicts, ["21"]);
  assert.deepEqual(evidence.values, [["22", 2199]]);
});
test("empty legacy sitemap evidence refreshes automatically and a removed MRP fails live validation", async () => {
  const raw = { ...product(), sitemapProduct: true };
  const old = extract("", raw);
  delete old.manufacturerChecked;
  const cache = new Map([["45", { pageMrp: old }]]);
  const read = (content) => async (_s, url) => ({
    buffer: Buffer.from(
      url.endsWith("robots.txt") ? "User-agent: *\nAllow: /" : content,
    ),
  });
  await enrichPrices(source, [raw], read(html()), cache);
  assert.equal(stats(raw, source).verified, true);
  const live = product();
  await verifyLive(
    live,
    source,
    { source: raw },
    read(html("Online price:</b>1049")),
  );
  assert.equal(stats(live, source).verified, false);
});
