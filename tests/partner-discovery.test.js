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
