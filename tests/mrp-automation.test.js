"use strict";
process.env.PARTNER_IMPORT_KEY = require("node:crypto")
  .randomBytes(32)
  .toString("hex");
const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  resolve,
  exempt,
  metadata,
  label,
  stats,
} = require("../utils/partner/mrp");
const {
  policy,
  summary,
  decode,
  normalize,
  index,
  match,
  fetchList,
} = require("../utils/partner/mrpFeed");
const { prepare } = require("../utils/partner/repair");
const { normalized } = require("../utils/partner/product");
const {
  shopify,
  woo,
  magento,
  structured,
  decodeRows,
} = require("../utils/partner/adapters");
const source = {
  _id: "qa",
  origin: "https://supplier.example",
  platform: "shopify",
  repairEnabled: true,
  currency: "INR",
  statusSales: true,
  autoOffers: true,
  priceMode: "smart99",
};
const item = {
  title: "Hoodie",
  vendor: "Supplier",
  product_type: "Jackets",
  id: 21,
  handle: "hoodie",
  images: [{ src: source.origin + "/one.jpg" }],
  options: [{ name: "Size" }],
  variants: [
    {
      id: 11,
      sku: "SMALL",
      barcode: "001",
      price: "1699",
      available: true,
      option1: "S",
      compare_at_price: "2199",
    },
    {
      id: 12,
      sku: "LARGE",
      barcode: "002",
      price: "1799",
      available: false,
      option1: "L",
      compare_at_price: "2399",
    },
  ],
};
const raw = shopify(item, source);
const now = Date.now();
const approved = {
  mode: "compare",
  scope: "all",
  confirm: true,
  evidence: "Test supplier pricing schedule 12",
  until: new Date(now + 86400000).toISOString(),
};
const rule = (extra) => policy({ ...approved, ...extra }, source, "admin", now);
test("only explicit, isolated Indian MRP declarations count", () => {
  assert.equal(label("<p>MRP: Rs.999/- incl. of all taxes.</p>"), 999);
  assert.equal(label("<li>Maximum Retail Price: ₹2,199.50</li>"), 2199.5);
  for (const text of [
    "₹2199",
    "Was ₹2,199",
    "MRP: $50",
    "MRP: 10.99 USD",
    "MRP: ₹10 to ₹30",
    "<del>MRP: ₹999</del>",
    "<script>MRP: ₹999</script>",
    "MRP: ₹999\nMRP: ₹499",
    "MRP: ₹899 for S",
  ])
    assert.equal(label(text), null);
  const cap = {
    ...raw,
    description: "<li>MRP: Rs.999/- incl. of all taxes.</li>",
  };
  assert.equal(stats(cap, source).verified, false);
  cap.variants = cap.variants.map((v) => ({ ...v, sourcePrice: 349 }));
  assert.equal(stats(cap, source).verified, true);
  assert.equal(normalized(cap, source).fields.price, 499);
});
test("Shopify compare-at stays separate until dated approval and scopes never bleed across variants", () => {
  assert.equal(stats(raw, source).verified, false);
  for (const input of [
    { confirm: false },
    { until: "2001-01-01" },
    { evidence: "" },
    { scope: "products", ids: [] },
  ])
    assert.throws(() => rule(input));
  const c = { ...source, mrpPolicy: rule({ scope: "variants", ids: ["11"] }) };
  assert.deepEqual(
    resolve(raw, c, now).variants.map((v) => v.mrp),
    [2199, undefined],
  );
  assert.equal(stats(raw, c, now + 86400000).verified, false);
  assert.equal(
    stats(raw, { ...c, mrpPolicy: rule({ scope: "products", ids: ["2"] }) })
      .verified,
    false,
  );
  const global = { ...c, mrpPolicy: rule({}) };
  const prices = normalized(raw, global).fields.variantPrices;
  assert.deepEqual(
    prices.map((v) => v.customerUnitAmount),
    [179900, 189900],
  );
  assert.equal(prices[0].comparison.percent, 18);
  assert.equal(prices[0].comparison.savings, 40000);
  assert.equal(normalized(raw, global).fields.price, 1799);
  assert.throws(
    () => normalized(raw, { ...global, verifiedMrps: { v_12: 1800 } }),
    /exceeds/,
  );
  assert.equal(
    resolve(
      { ...raw, variants: [{ ...raw.variants[0], compareAtPrice: null }] },
      global,
    ).variants[0].mrp,
    undefined,
  );
});
test("explicit metadata is distinct from regular, sale and cost data", () => {
  const fields = metadata({ meta_data: [{ key: "_mrp", value: "999" }] });
  assert.equal(resolve(fields, source).mrp, 999);
  for (const p of [
    woo({ permalink: source.origin, maximum_retail_price: 999 }, source),
    magento(
      {
        sku: "A",
        custom_attributes: [{ attribute_code: "manufacturer_mrp", value: 999 }],
      },
      source,
    ),
    { maximumRetailPrice: 999 },
    ...structured(
      '<script type="application/ld+json">{"@type":"Product","offers":{"mrp":999,"price":599,"priceCurrency":"INR"}}</script>',
      source.origin,
    ),
  ]) {
    assert.equal(resolve(p, source).mrp, 999);
  }
  assert.equal(
    resolve(
      {
        mrpField: {
          type: "money",
          value: '{"amount":"999","currencyCode":"INR"}',
        },
      },
      source,
    ).mrp,
    999,
  );
  assert.equal(
    stats(
      {
        regularPrice: 2000,
        original_price: 1000,
        retail_price: 800,
        supplierCost: 400,
      },
      source,
    ).verified,
    false,
  );
  assert.throws(() => resolve({ mrp: 0 }, source));
  assert.throws(() => resolve({ mrp: 999, currency: "USD" }, source));
  const json = decodeRows(
    Buffer.from(
      '{"products":[{"selling_price":"500","original_price":"800","maximumRetailPrice":"900"}]}',
    ),
    "application/json",
  ).rows[0];
  assert.equal(json.sourcePrice, "500");
  assert.equal(json.regularPrice, "800");
  assert.equal(resolve(json, source).mrp, 900);
});
test("authorized list readers match stable identifiers, handle duplicate and mismatched rows, refuse unrelated products", () => {
  const toBook = (body, type) =>
    index(
      decode(Buffer.from(body), type)
        .map((r) => normalize(r, source.origin))
        .filter(Boolean),
    );
  for (const [body, type] of [
    ["Product ID,MRP\np_21,2100", "text/csv"],
    ['{"values":[["Variant ID","MRP"],["v_11",2100]]}', "application/json"],
    [
      '{"prices":[{"EAN":"001","manufacturer_mrp":"2100"}]}',
      "application/json",
    ],
    [
      "<products><product><sku>small</sku><mrp>2100</mrp></product></products>",
      "application/xml",
    ],
    [
      "Product URL,MRP\nhttps://supplier.example/products/hoodie?utm_campaign=foo,2100",
      "text/csv",
    ],
  ]) {
    const book = toBook(body, type);
    assert.equal(match(book, raw, raw.variants[0], source.origin), 2100);
    const c = {
      ...source,
      mrpBook: book,
      mrpPolicy: rule({ mode: "feed", url: "https://catalogue.example/feed" }),
    };
    assert.equal(prepare(raw, c).variants[0].mrp, 2100);
  }
  const lookup = (csv) =>
    match(toBook(csv, "text/csv"), raw, raw.variants[0], source.origin);
  assert.throws(() => lookup("SKU,MRP\nsmall,1000\nsmall,1300"), /ambiguous/);
  assert.throws(() => lookup("Product ID,Variant ID,MRP\np_22,v_11,1800"));
  assert.equal(lookup("SKU,MRP\nlarge,999"), undefined);
  assert.throws(() => lookup("GTIN,MRP\n001,=1000"));
  assert.throws(() =>
    decode(Buffer.from("<!DOCTYPE x><products/>"), "text/xml"),
  );
});
test("feed URLs and tokens remain encrypted, private addresses and redirects fail closed", async () => {
  for (const url of [
    "http://example.org",
    "https://localhost",
    "https://127.0.0.1",
    "https://169.254.169.254/",
    "https://test@example.org",
  ])
    assert.throws(() => rule({ mode: "feed", url }));
  const p = rule({
    mode: "feed",
    url: "https://catalogue.example/list?key=secret",
    authorization: "Bearer secret",
  });
  assert.ok(!JSON.stringify(p).includes("secret"));
  assert.ok(!summary(p).location);
  const rows = await fetchList(source, p, async (url, image, options) => {
    assert.throws(() => options.beforeRedirect("https://example.net"));
    assert.equal(options.origin, "https://catalogue.example");
    assert.equal(options.authorization, "Bearer secret");
    return { buffer: Buffer.from("Variant ID,MRP\n11,2199"), type: "text/csv" };
  });
  assert.equal(rows[0].mrp, 2199);
  await assert.rejects(
    fetchList({ ...source, _id: "other" }, p, () => assert.fail()),
  );
});
test("documented exception only applies to named products during its validity", () => {
  assert.throws(() => rule({ mode: "exempt", scope: "all" }));
  const c = {
    ...source,
    mrpPolicy: rule({ mode: "exempt", scope: "products", ids: ["21"] }),
  };
  assert.ok(exempt(c, raw));
  assert.ok(!exempt(c, { ...raw, id: 22 }));
  assert.ok(!exempt(c, raw, now + 86400000));
});
