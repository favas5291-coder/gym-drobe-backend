const test = require("node:test"),
  assert = require("node:assert/strict");
const { quote, estimateProfit } = require("../utils/partner/pricing");
const { normalized } = require("../utils/partner/product");
const {
  page,
  detect,
  decodeRows,
  structured,
} = require("../utils/partner/adapters");
const { encrypt, decrypt, secureUrl } = require("../utils/partner/access");
const { reconcileStock } = require("../utils/partner/worker");
const { publicAddress } = require("../utils/productSource");
const base = {
  origin: "https://partner.example",
  markup: 10,
  rounding: "paise",
};
const bag = {
  id: "bag",
  name: "Training bag",
  brand: "Partner",
  category: "Bag",
  url: "/products/bag",
  currency: "INR",
  images: ["https://partner.example/bag.webp"],
  variants: [
    { size: "S", color: "Red", stock: 2, sourcePrice: "999" },
    { size: "M", color: "Red", stock: 0, sourcePrice: "500" },
  ],
};
test("all requested INR examples use source paise, including sale and override pricing", () => {
  for (const [price, expected] of [
    [500, 55000],
    [999, 109890],
    [1000, 110000],
    [1500, 165000],
    [2000, 220000],
    [5000, 550000],
    [10000, 1100000],
  ])
    assert.equal(
      quote({ sourcePrice: price, currency: "INR" }).sellingPaise,
      expected,
    );
  for (const pct of [5, 10, 15, 20, 12.34])
    assert.equal(
      quote({ sourcePrice: 100, currency: "INR", markup: pct }).sellingPaise,
      10000 + pct * 100,
    );
  assert.equal(
    quote({ sourcePrice: 999, currency: "INR", rounding: "rupee" })
      .sellingPaise,
    109900,
  );
  assert.equal(
    quote({ sourcePrice: 999, currency: "INR", override: 990, mrp: 1000 })
      .sellingPaise,
    99000,
  );
  assert.throws(
    () => quote({ sourcePrice: 1000, currency: "INR", mrp: 1050 }),
    /MRP/,
  );
  assert.throws(() => quote({ sourcePrice: 0, currency: "INR" }));
  assert.throws(() => quote({ sourcePrice: "20.005", currency: "INR" }));
  assert.throws(() => quote({ sourcePrice: 4, currency: "USD" }));
  assert.equal(estimateProfit(110000, {}), null);
  assert.equal(
    estimateProfit(110000, {
      supplierCost: 1000,
      gatewayCharges: 22,
      shipping: 45,
      tax: 8,
    }),
    2500,
  );
});
test("offer mapping preserves photos, safe text, size and colour stock and variant prices", () => {
  const p = normalized(
    { ...bag, description: "<b>Original</b> description" },
    base,
  ).fields;
  assert.equal(p.description, "Original description");
  assert.equal(p.variants.Red.M, 0);
  assert.equal(p.variants.Red.S, 2);
  assert.deepEqual(
    p.variantPrices.map((r) => r.customerUnitAmount),
    [109890, 55000],
  );
  assert.throws(
    () => normalized({ ...bag, variants: [{ sourcePrice: 999 }] }, base),
    /stock/,
  );
  assert.throws(
    () =>
      normalized(
        { ...bag, variants: [bag.variants[0], bag.variants[0]] },
        base,
      ),
    /Ambiguous/,
  );
  const actual = { stock: 1, variants: { Red: { S: 1, M: 0 } } };
  reconcileStock(p, { stock: 2, variants: { Red: { S: 2, M: 0 } } }, actual);
  assert.equal(p.variants.Red.S, 1);
});
test("CSV and XML parse quoted fields, reject entities and accept pagination", () => {
  const csv = 'id,name,price,sourcePrice\r\n1,"Bag, red",500,450';
  assert.equal(
    decodeRows(Buffer.from(csv), "text/csv").rows[0].name,
    "Bag, red",
  );
  const xml =
    "<products><product><id>1</id><name>Bag &amp; mat</name><price>999 INR</price></product><next>/feed/2</next></products>";
  const parsed = decodeRows(Buffer.from(xml), "application/xml");
  assert.equal(parsed.rows[0].sourcePrice, "999");
  assert.equal(parsed.next, "/feed/2");
  assert.throws(
    () => decodeRows(Buffer.from("<!DOCTYPE a><products/>"), "application/xml"),
    /declarations/,
  );
});
test("Shopify, WooCommerce and Magento detection selects the matching adapter", async () => {
  for (const [html, platform] of [
    ["Shopify.shop", "shopify"],
    ["woocommerce", "woocommerce"],
    ["Magento_Page", "magento"],
  ]) {
    const reader = async (_source, url) => url.endsWith("/robots.txt")
      ? { type: "text/plain", buffer: Buffer.from("User-agent: *\nAllow: /") }
      : { type: "text/html", buffer: Buffer.from(html) };
    assert.equal((await detect(base, reader)).platform, platform);
  }
  const records = Array.from({ length: 50 }, (_, id) => ({
    id,
    title: "Shaker",
    handle: "s" + id,
    options: [],
    variants: [{ price: "999", inventory_quantity: 4 }],
  }));
  const read = async (_src, url) => ({
    buffer: Buffer.from(
      JSON.stringify({ products: url.endsWith("page=1") ? records : [] }),
    ),
  });
  const first = await page({ ...base, platform: "shopify" }, "", read);
  assert.equal(first.rows.length, 50);
  assert.equal(first.next, "2");
  assert.equal(
    (await page({ ...base, platform: "shopify" }, first.next, read)).next,
    null,
  );
});
test("discovery walks a sitemap index and extracts product pages", async () => {
  const files = {
    "/robots.txt": "User-agent: *\nAllow: /",
    "/sitemap.xml":
      "<sitemapindex><sitemap><loc>https://partner.example/map.xml</loc></sitemap></sitemapindex>",
    "/map.xml":
      "<urlset><url><loc>https://partner.example/p/1</loc></url></urlset>",
    "/p/1":
      '<script type="application/ld+json">{"@type":"Product","sku":"1","name":"Bag","offers":{"price":500,"priceCurrency":"INR"}}</script>',
  };
  const read = async (_s, url) => ({
    buffer: Buffer.from(files[new URL(url).pathname]),
  });
  const source = { ...base, platform: "sitemap" };
  const first = await page(source, "", read);
  const second = await page(source, first.next, read);
  assert.equal(second.rows[0].name, "Bag");
  assert.equal(second.next, null);
  assert.equal(structured("", "https://partner.example").length, 0);
});
test("credential encryption binds tokens to the origin and feed reads stay on origin", () => {
  process.env.PARTNER_IMPORT_KEY = "18".repeat(32);
  const token = encrypt("example-fixture", base.origin);
  assert.equal(decrypt(token, base.origin), "example-fixture");
  assert.throws(() => decrypt(token, "https://other.example"));
  assert.throws(() => secureUrl("https://other.example/feed", base.origin));
  assert.throws(() => secureUrl("http://partner.example/feed", base.origin));
  assert.equal(publicAddress("127.0.0.1"), false);
  assert.equal(publicAddress("169.254.169.254"), false);
});

test("official Shopify inventory reads a second variant page and preserves discounted prices", async () => {
  const offer = (sku) => ({
    sku,
    price: "999",
    compareAtPrice: "1200",
    inventoryQuantity: 3,
    selectedOptions: [{ name: "Size", value: sku }],
  });
  const p = {
    id: "gid://shopify/Product/1",
    title: "Tee",
    vendor: "Partner",
    productType: "T-shirts",
    options: [{ name: "Size" }],
    images: { nodes: [], pageInfo: {} },
    status: "ACTIVE",
    onlineStoreUrl: base.origin + "/tee",
    variants: {
      nodes: [offer("M")],
      pageInfo: { hasNextPage: true, endCursor: "v1" },
    },
  };
  const fixture = async (_source, _url, _types, { graphql }) => {
    const data = graphql.variables.id
      ? {
          product: {
            variants: {
              nodes: [offer("L")],
              pageInfo: { hasNextPage: false, endCursor: "v2" },
            },
          },
        }
      : {
          shop: { currencyCode: "INR" },
          products: { nodes: [p], pageInfo: { hasNextPage: false } },
        };
    return { buffer: Buffer.from(JSON.stringify({ data })) };
  };
  const { rows } = await page(
    { ...base, platform: "shopify-admin", dispatchConfirmed: true },
    null,
    fixture,
  );
  assert.deepEqual(
    rows[0].variants.map((v) => v.size),
    ["M", "L"],
  );
  assert.equal(rows[0].variants[1].regularPrice, "1200");
  assert.equal(rows[0].variants[1].mrp, undefined);
});
test("WooCommerce variable products preserve each sellable quantity; Magento complex promotions need review", async () => {
  const product = {
    id: 1,
    name: "Tee",
    type: "variable",
    status: "publish",
    categories: [{ name: "T-shirts" }],
    brands: [{ name: "Partner" }],
  };
  const variants = [
    {
      id: 2,
      sku: "TEE-M",
      price: "999",
      regular_price: "1200",
      status: "publish",
      stock_quantity: 3,
      stock_status: "instock",
      attributes: [{ name: "Size", option: "M" }],
    },
  ];
  const fixture = async (_source, url) => ({
    buffer: Buffer.from(
      JSON.stringify(url.includes("variations") ? variants : [product]),
    ),
  });
  const result = await page(
    { ...base, platform: "woocommerce", dispatchConfirmed: true },
    null,
    fixture,
  );
  assert.deepEqual(result.rows[0].variants[0], {
    id: 2,
    sku: "TEE-M",
    size: "M",
    color: undefined,
    sourcePrice: "999",
    regularPrice: "1200",
    stock: 3,
    availability: true,
  });
  const magento = require("../utils/partner/adapters").magento;
  assert.equal(
    magento({ type_id: "configurable", custom_attributes: [] }, base)
      .unsupported,
    true,
  );
  assert.equal(
    magento(
      {
        type_id: "simple",
        price: 999,
        status: 1,
        extension_attributes: { stock_item: { qty: 2 } },
      },
      base,
    ).stock,
    2,
  );
});

test("Magento blocks a disabled stock item even when a quantity remains on record", () => {
  const { magento } = require("../utils/partner/adapters");
  const item = {
    type_id: "simple",
    status: 1,
    price: 999,
    extension_attributes: { stock_item: { qty: 3, is_in_stock: false } },
  };
  assert.equal(magento(item, base).availability, false);
  item.extension_attributes.stock_item.is_in_stock = true;
  assert.equal(magento(item, base).availability, true);
});

test("collection pagination keeps same-origin product and next links", () => {
  const { catalogueLinks } = require("../utils/partner/collectionPages");
  assert.deepEqual(
    catalogueLinks(
      '<a href="/products/tee">Tee</a><a rel="next" href="?page=2">Next</a><a href="https://elsewhere.com/products/tee">Other</a>',
      base.origin + "/collections/training",
      base.origin,
    ),
    [
      base.origin + "/products/tee",
      base.origin + "/collections/training?page=2",
    ],
  );
});

test("media domain approval applies to galleries, colour images and video", () => {
  for (const extra of [
    { images: ["https://unapproved.example/bag"] },
    {
      colorImages: [
        { color: "Red", images: ["https://unapproved.example/red"] },
      ],
    },
    { videoUrl: "https://unapproved.example/video" },
  ])
    assert.throws(
      () => normalized({ ...bag, ...extra }, base),
      /Approve the partner media host/,
    );
});

test("supplier cost markup uses contract prices and preserves retail and overrides", () => {
  const source = { ...base, pricingBasis: "supplierCost" };
  const raw = { ...bag, supplierCost: 500 };
  assert.equal(normalized(raw, source).fields.price, 550);
  assert.equal(normalized(raw, source, { price: 599 }).fields.price, 599);
  assert.equal(raw.variants[0].sourcePrice, "999");
  assert.throws(() => normalized(bag, source), /supplier cost/);
});
