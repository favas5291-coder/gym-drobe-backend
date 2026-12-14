const test = require("node:test");
const assert = require("node:assert/strict");
const { parse } = require("../utils/partner/hydrogen");
const { sitemap } = require("../utils/partner/discovery");
const { liveProduct } = require("../utils/partner/adapters");
const { normalized } = require("../utils/partner/product");
const source = {
  origin: "https://store.example",
  platform: "shopify",
  currency: "INR",
  priceMode: "smart99",
  repairEnabled: true,
};
const url = source.origin + "/products/test";
function render(change = () => {}) {
  const opts = ["S", "M", "L", "XL", "2XL"].map((name, i) => ({
    name,
    firstSelectableVariant: {
      id: "gid://shopify/ProductVariant/" + (i + 1),
      product: { handle: "test" },
      sku: "SKU-" + name,
      availableForSale: i !== 4,
      price: { currencyCode: "INR", amount: "1049.0" },
      selectedOptions: [{ name: "Size", value: name }],
    },
  }));
  const product = {
    id: "gid://shopify/Product/111",
    vendor: "Fitness",
    title: "Polo T-shirt",
    productType: "Polo",
    colorName: { value: "Stud Black" },
    handle: "test",
    availableForSale: true,
    images: { nodes: [{ url: source.origin + "/blue.jpg" }] },
    options: [{ name: "Size", optionValues: opts }],
    selectedOrFirstAvailableVariant: opts[0].firstSelectableVariant,
  };
  const ld = {
    "@type": "Product",
    url,
    sku: "SKU-S",
    name: product.title,
    brand: { name: product.vendor },
    offers: {
      "@type": "Offer",
      url,
      price: "1049",
      priceCurrency: "INR",
      availability: "https://schema.org/InStock",
    },
  };
  change(product, ld);
  const table = [];
  function store(v) {
    const i = table.push(null) - 1;
    table[i] = Array.isArray(v)
      ? v.map(store)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v).map(([k, x]) => ["_" + store(k), store(x)]),
          )
        : v;
    return i;
  }
  store({
    loaderData: {
      root: {},
      "routes/products.$handle": { product, recommendations: [{ id: 2 }] },
    },
  });
  return (
    '<link rel="canonical" href="' +
    url +
    '"><script type="application/ld+json">' +
    JSON.stringify(ld) +
    "</script><script>window.__reactRouterContext.streamController.enqueue(" +
    JSON.stringify(JSON.stringify(table)) +
    ")</script>"
  );
}
test("headless catalogue includes each confirmed variant with exact INR price, no invented MRP or stock count", async () => {
  const html = render();
  const row = parse(html, url, source);
  assert.deepEqual(
    row.variants.map((v) => v.availability),
    [true, true, true, true, false],
  );
  assert.ok(
    row.variants.every(
      (v) => v.stock == null && v.mrp == null && v.color === "Stud Black",
    ),
  );
  assert.ok(row.offerProof);
  assert.deepEqual(
    normalized(row, source, {}, { preview: true }).pricingDetails.map(
      (q) => q.sellingPaise,
    ),
    Array(5).fill(119900),
  );
  const calls = [];
  const read = async (_, address) => {
    calls.push(address);
    return { buffer: Buffer.from(address === url ? html : "") };
  };
  assert.equal(
    (await liveProduct(source, { source: row }, read)).variants.length,
    5,
  );
  assert.deepEqual(calls, [source.origin + "/robots.txt", url]);
});
test("no approval from recommendations, conditional offers, incomplete or inconsistent variants", () => {
  for (const change of [
    (p) => (p.isGiftCard = true),
    (p) => (p.handle = "other"),
    (p) => (p.requiresSellingPlan = true),
    (p) => p.options.push({ name: "Color" }),
    (p) => (p.options[0].optionValues[2].firstSelectableVariant = null),
    (p) => (p.options[0].optionValues[1].firstSelectableVariant.sku = "SKU-S"),
    (p, d) => (d.offers.price = "1"),
    (p, d) => (d.offers.priceCurrency = "USD"),
    (p, d) => (d.offers.requiresCoupon = true),
    (p, d) => (d.offers.availability = "https://schema.org/OutOfStock"),
  ])
    assert.throws(() => parse(render(change), url, source), /Cannot verify/);
  const row = parse(
    render(
      (p) =>
        (p.options[0].optionValues[2].firstSelectableVariant.price.amount =
          "1149"),
    ),
    url,
    source,
  );
  assert.equal(row.offerProof, undefined);
  assert.equal(row.variants[2].sourcePrice, "1149");
});
test("replay legacy all-404 cursor once, then skip unsupported Ajax URLs and report final failures", async () => {
  const seen = [];
  const read = async (_, u) => {
    seen.push(u);
    if (u.endsWith("/sitemap.xml"))
      return {
        buffer: Buffer.from(
          "<urlset><url><loc>" + url + "</loc></url></urlset>",
        ),
      };
    if (u === url) return { buffer: Buffer.from(render()) };
    if (u.endsWith("robots.txt")) return { buffer: Buffer.from("") };
    throw Object.assign(Error("missing"), { httpStatus: 404 });
  };
  const result = await sitemap(
    source,
    JSON.stringify({ skipped: 12, reasons: { http404: 12 }, found: 0 }),
    read,
  );
  assert.equal(result.rows.length, 1);
  assert.ok(!seen.includes(url + ".js"));
  await assert.rejects(
    sitemap(
      source,
      JSON.stringify({
        pageFormats: 2,
        found: 0,
        maps: [],
        pages: [url + "-missing"],
        seen: [],
        checked: 1,
        reasons: { http404: 1 },
        skipped: 1,
      }),
      read,
    ),
    (e) => e.discoverySummary?.discoverySkipped === 2,
  );
});
