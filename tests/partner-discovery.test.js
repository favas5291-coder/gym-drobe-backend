const test = require("node:test");
const assert = require("node:assert/strict");
const { gzipSync } = require("node:zlib");
const { page } = require("../utils/partner/adapters");
const { xml, locations } = require("../utils/partner/discovery");
const { normalized } = require("../utils/partner/product");

test("restricted Shopify pagination recovers via nested gzip maps with exact product identity", async () => {
  const source = {
    origin: "https://restricted.example",
    platform: "shopify",
    priceMode: "smart99",
    currency: "INR",
    repairEnabled: true,
  };
  const variant = {
    id: 2,
    product_id: 1,
    sku: "BLUE-S",
    option1: "S",
    price: "599.00",
    price_currency: "INR",
  };
  const base = {
    id: 1,
    handle: "shirt",
    title: "Shirt",
    product_type: "T-Shirts",
    vendor: "Example",
    options: [{ name: "Size" }],
    images: [{ src: source.origin + "/shirt.jpg" }],
    variants: [variant],
  };
  const files = {
    "/robots.txt":
      "User-agent: *\nDisallow: *page=\nDisallow: /products/private",
    "/sitemap.xml":
      "<sitemapindex><sitemap><loc>/sitemap_products.xml.gz</loc></sitemap><sitemap><loc>/sitemap_blogs_1.xml</loc></sitemap></sitemapindex>",
    "/sitemap_products.xml.gz": gzipSync(
      "<urlset>" +
        [
          "/",
          "/products/shirt",
          "/products/shirt#photo",
          "/products/private",
          "/blogs/x",
          "https://other.example/products/abc",
        ]
          .map((link) => "<url><loc>" + link + "</loc></url>")
          .join("") +
        "</urlset>",
    ),
    "/products/shirt.json": JSON.stringify({ product: base }),
    "/products/shirt.js": JSON.stringify({
      ...base,
      variants: [{ ...variant, price: 59900, available: true }],
    }),
  };
  const read = async (_, url) => {
    assert.equal(new URL(url).origin, source.origin);
    assert.ok(files[new URL(url).pathname], url);
    return { buffer: Buffer.from(files[new URL(url).pathname]) };
  };
  const first = await page(source, null, read);
  assert.equal(first.discoveryMethod, "sitemap");
  const last = await page(source, first.next, read);
  assert.equal(last.rows.length, 1);
  assert.equal(last.skipped, 1);
  assert.deepEqual(last.reasons, { policy: 1 });
  assert.equal(last.next, null);
  assert.equal(last.rows[0].variants[0].availability, true);
  assert.equal(
    normalized(last.rows[0], source, {}, { preview: true }).pricingDetails[0]
      .sellingPaise,
    69900,
  );
  files["/products/shirt.js"] = files["/products/shirt.js"].replace(
    "BLUE-S",
    "RED-S",
  );
  await assert.rejects(page(source, first.next, read), /authorized feed/);
});
test("reject entities and oversized expansions; deduplicate 10,000 product links", () => {
  assert.throws(
    () => xml(Buffer.from("<!DOCTYPE a><urlset/>")),
    /declarations/,
  );
  assert.throws(() => xml(gzipSync(Buffer.alloc(12000001))));
  const tree = xml(
    Buffer.from(
      "<urlset>" +
        Array.from(
          { length: 10000 },
          (_, i) => "<url><loc>/products/" + i + "</loc></url>",
        ).join("") +
        "</urlset>",
    ),
  );
  const state = { pages: [], done: [] };
  for (let i = 0; i < 2; i++)
    locations(
      tree,
      { platform: "shopify", origin: "https://shop.example" },
      state,
    );
  assert.equal(state.pages.length, 10000);
});
test("provider throttling and private access errors do not trigger alternate requests", async () => {
  for (const error of [{ retryAfterMs: 9000 }, { httpStatus: 403 }]) {
    let calls = 0;
    await assert.rejects(
      page(
        { origin: "https://hold.example", platform: "shopify" },
        null,
        async (_, url) => {
          if (url.endsWith("robots.txt"))
            return { buffer: Buffer.from("User-agent: *\nAllow: /") };
          calls++;
          throw Object.assign(Error("stop"), error);
        },
      ),
      /stop/,
    );
    assert.equal(calls, 1);
  }
});

test("Shopify 404 recovers through exact INR page offers and Ajax with fresh evidence", async () => {
  const source = {
    origin: "https://page-offers.example",
    platform: "shopify",
    priceMode: "smart99",
    currency: "INR",
    repairEnabled: true,
  };
  const url = source.origin + "/products/shirt";
  const offer = {
    "@type": "Offer",
    sku: "BLUE-S",
    priceCurrency: "INR",
    price: "599.00",
    url: url + "?variant=2",
  };
  const ajax = {
    url: "/products/shirt",
    title: "Shirt",
    vendor: "Vendor",
    id: 1,
    handle: "shirt",
    images: ["//cdn.shopify.com/shirt.jpg"],
    options: [{ name: "Size" }],
    variants: [
      { id: 2, sku: "BLUE-S", price: 59900, option1: "S", available: false },
    ],
  };
  const reader = async (_, address) => {
    if (address === url + ".json")
      throw Object.assign(Error("missing"), { httpStatus: 404 });
    const data = {
      "/robots.txt": "User-agent: *\nAllow: /",
      "/sitemap.xml": "<urlset><url><loc>" + url + "</loc></url></urlset>",
      "/products/shirt":
        '<script type="application/ld+json">' +
        JSON.stringify({ "@type": "Product", url, offers: [offer] }) +
        "</script>",
      "/products/shirt.js": JSON.stringify(ajax),
    };
    return { buffer: Buffer.from(data[new URL(address).pathname]) };
  };
  const result = await require("../utils/partner/discovery").sitemap(
    source,
    null,
    reader,
  );
  const row = result.rows[0];
  assert.equal(row.variants[0].availability, false);
  assert.equal(row.variants[0].sourcePrice, "599.00");
  assert.deepEqual(row.pageMrp.values, []);
  offer.priceValidUntil = "2023-09-30";
  await assert.rejects(
    require("../utils/partner/adapters").liveProduct(
      source,
      { source: row },
      reader,
    ),
    /Cannot verify/,
  );
});

test("page-only Shopify compares require scoped approval, stay private and expire", async () => {
  const source = {
    origin: "https://approved-page.example", platform: "shopify",
    currency: "INR", priceMode: "smart99", repairEnabled: true, statusSales: true,
    autoOffers: true, mrpRequired: true, mrpPolicy: {
      mode: "compare", scope: "variants", ids: ["gid://shopify/ProductVariant/2"],
      evidence: "Synthetic supplier approval", confirmedAt: Date.now() - 1000,
      until: Date.now() + 60000,
    },
  };
  const url = source.origin + "/products/shirt";
  const item = {
    id: 1, url: "/products/shirt", handle: "shirt", title: "Shirt",
    vendor: "Test", type: "T-Shirts", images: ["//cdn.shopify.com/shirt.jpg"],
    options: [{ name: "Size" }],
    variants: ["S", "M"].map((size, i) => ({
      id: i + 2, product_id: 1, option1: size, sku: "BLUE-" + size, available: true,
      price: 59900, compare_at_price: 99950, regular_price: 99950,
    })),
  };
  const schema = {
    "@type": "Product", url, offers: item.variants.map(v => ({
      "@type": "Offer", sku: v.sku, priceCurrency: "INR", price: "599.00",
      url: url + "?variant=" + v.id,
    })),
  };
  const files = {
    "/robots.txt": "User-agent: *\nAllow: /",
    "/products/shirt": '<script type="application/ld+json">' + JSON.stringify(schema) + '</script>',
    "/products/shirt.js": JSON.stringify(item),
  };
  const reader = async (_, address) => ({ buffer: Buffer.from(files[new URL(address).pathname]) });
  const raw = await require("../utils/partner/shopifyPage").readPage(source, url, reader);
  assert.deepEqual(raw.variants.map(v => v.compareAtPrice), ["999.50", undefined]);
  const prices = normalized(raw, source).fields.variantPrices;
  assert.deepEqual(prices.map(v => v.mrpUnitAmount), [99950, null]);
  assert.deepEqual(prices.map(v => v.customerUnitAmount), [69900, 69900]);
  assert.ok(prices.every(v => !v.comparison));
  source.mrpPolicy.until = Date.now() - 1;
  assert.ok(normalized(raw, source).fields.variantPrices.every(v => v.mrpUnitAmount === null));
});

test("a confirmed Shopify pair can commit the price only for an approved brand, never supply MRP", () => {
  const { commitment } = require("../utils/partner/retailDisplay");
  const { fingerprint } = require("../utils/partner/pageMrp");
  const origin = "https://pair.example";
  const source = {
    origin,
    supplier: "one",
    cataloguePermission: {
      showPending: true,
      approvedAt: new Date(),
      supplier: "one",
      origin,
    },
    autoPublish: true,
    releaseWhenReady: true,
    syncPrice: true,
    platform: "shopify",
    priceMode: "smart99",
    currency: "INR",
    dispatchConfirmed: true,
  };
  const raw = {
    id: 1,
    url: origin + "/products/shirt",
    sitemapProduct: true,
    currency: "INR",
    inventoryUrl: "/products/shirt.json",
    fulfillmentReady: true,
    variants: [{ id: 2, sku: "X", sourcePrice: 599 }],
  };
  raw.offerProof = { checkedAt: Date.now(), key: fingerprint(raw) };
  const input = {
    source,
    row: {},
    raw,
    reason: "A verified MRP is missing.",
    prices: [{ customerUnitAmount: 69900 }],
    pricingDetails: [{ sellingPaise: 69900 }],
    until: Date.now() + 50000,
  };
  assert.equal(commitment(input), input.until);
  assert.equal(raw.mrp, undefined);
  assert.equal(
    commitment({ ...input, source: { ...source, awaitingPublication: true } }),
    undefined,
  );
  assert.equal(
    commitment({ ...input, source: { ...source, supplier: "two" } }),
    undefined,
  );
  raw.variants[0].sku = "changed";
  assert.equal(commitment(input), undefined);
});
