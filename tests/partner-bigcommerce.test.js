"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { detect, page, liveProduct } = require("../utils/partner/adapters");
const { normalized } = require("../utils/partner/product");
const { resolve } = require("../utils/partner/mrp");
const origin = "https://authorized-brand.example";
const feed =
  origin +
  "/authorized/v3/catalog/products?include=variants,images,custom_fields,modifiers&brand_id=111";
const source = {
  origin,
  feed,
  platform: "feed",
  currency: "INR",
  dispatchConfirmed: true,
  autoOffers: true,
  repairEnabled: true,
  priceMode: "smart99",
  brand: "Fixture",
};
const variant = (id, color, size, stock, price) => ({
  id,
  sku: "v-" + id,
  product_id: 123,
  inventory_level: stock,
  calculated_price: price,
  image_url: origin + "/" + color + ".jpg",
  option_values: [
    { option_display_name: "Colour", label: color },
    { option_display_name: "Size", label: size },
  ],
});
const row = {
  id: 123,
  sku: "tee",
  name: "Training T-shirt",
  type: "physical",
  inventory_tracking: "variant",
  availability: "available",
  is_visible: true,
  custom_url: { url: "/training-tee/" },
  price: 2199,
  sale_price: 1699,
  retail_price: 2999,
  cost_price: 100,
  custom_fields: [{ name: "Maximum Retail Price", value: 2199 }],
  variants: [
    variant(1, "Black", "S", 3, 1699),
    variant(2, "Brown", "M", 0, 1499),
  ],
  images: [{ url_standard: origin + "/main.jpg", is_thumbnail: true }],
};
const response = (data) => ({
  type: "application/json",
  buffer: Buffer.from(JSON.stringify(data)),
});
const read = (rows, pagination) => async () =>
  response({ data: rows, meta: { pagination } });

test("authorized V3 pages retain include fields, count totals and follow next links or page counters", async () => {
  const first = await page(
    source,
    null,
    read([row], {
      total: 3,
      current_page: 1,
      total_pages: 3,
      links: { next: "?page=2" },
    }),
  );
  assert.equal(first.total, 3);
  const next = new URL(first.next);
  assert.equal(
    next.searchParams.get("include"),
    "variants,images,custom_fields,modifiers",
  );
  assert.equal(next.searchParams.get("page"), "2");
  assert.equal(next.searchParams.get("brand_id"), "111");
  const second = await page(
    source,
    first.next,
    read([row], { current_page: 2, total_pages: 3 }),
  );
  assert.equal(new URL(second.next).searchParams.get("page"), "3");
  const last = await page(
    source,
    second.next,
    read([row], { current_page: 3, total_pages: 3 }),
  );
  assert.equal(last.next, null);
  await assert.rejects(
    page(
      source,
      null,
      read([row], { links: { next: "https://other.example/private" } }),
    ),
    /partner origin/,
  );
});

test("BigCommerce variant visibility, images, discount and explicit MRP survive real normalization", async () => {
  const {
    rows: [item],
  } = await page(source, null, read([row]));
  const { fields } = normalized(item, source);
  assert.equal(fields.price, 1599);
  assert.equal(fields.variantPrices[0].customerUnitAmount, 179900);
  assert.equal(fields.variantPrices[0].comparison.percent, 18);
  assert.equal(fields.variantPrices[1].mrpUnitAmount, 219900);
  assert.equal(fields.variants.Black.S, 3);
  assert.equal(fields.variants.Brown.M, 0);
  assert.deepEqual(fields.colorImages, [
    { color: "Black", images: [origin + "/Black.jpg"] },
    { color: "Brown", images: [origin + "/Brown.jpg"] },
  ]);
  assert.equal(item.supplierCost, undefined);
  assert.equal(item.cost_price, undefined);
  const {
    rows: [plain],
  } = await page(source, null, read([{ ...row, custom_fields: [] }]));
  assert.equal(resolve(plain, source).variants[0].mrp, undefined);
});

test("checkout uses current detail data, blocks changed mappings and rejects invalid source destinations", async () => {
  const {
    rows: [item, bad, cross],
  } = await page(
    source,
    null,
    read([
      row,
      { ...row, custom_url: { url: "https://elsewhere.example/t" } },
      { ...row, inventoryUrl: "https://127.0.0.1/foo" },
    ]),
  );
  assert.equal(bad.unsupported, true);
  assert.equal(cross.unsupported, true);
  const listing = { source: item, externalId: "123" };
  await assert.rejects(
    liveProduct(
      source,
      { ...listing, source: { ...item, inventoryUrl: undefined } },
      () => assert.fail("No request without an authorised endpoint"),
    ),
    /live product endpoint/,
  );
  const current = await liveProduct(source, listing, async (_, url) => {
    assert.equal(new URL(url).pathname, "/authorized/v3/catalog/products/123");
    return response({
      data: {
        ...row,
        variants: [variant(1, "Black", "S", 0, 1699), row.variants[1]],
      },
    });
  });
  assert.equal(normalized(current, source).fields.stock, 0);
  await assert.rejects(
    liveProduct(source, listing, async () =>
      response({
        data: {
          ...row,
          variants: [variant(3, "Black", "S", 5, 1699), row.variants[1]],
        },
      }),
    ),
    /options changed/,
  );
});

test("shared or untracked stock never turns into invented variant quantities", async () => {
  const {
    rows: [shared, unknown, foreign, simple],
  } = await page(
    source,
    null,
    read([
      { ...row, inventory_tracking: "product", inventory_level: 7 },
      { ...row, inventory_tracking: "none", variants: [row.variants[0]] },
      { ...row, currency_code: "USD" },
      {
        ...row,
        variants: [],
        inventory_tracking: "product",
        inventory_level: 2,
        sale_price: 0,
        price: 500,
      },
    ]),
  );
  assert.equal(shared.unsupported, true);
  assert.equal(unknown.variants[0].stock, undefined);
  assert.throws(() => normalized(unknown, source), /stock quantity unknown/);
  assert.throws(() => normalized(foreign, source), /INR/);
  assert.equal(normalized(simple, source).fields.price, 599);
});

test("BigCommerce homepage detection prefers authorized feeds and falls back to its product sitemap", async () => {
  const home = (html) => async (_, url) => ({
    buffer: Buffer.from(url.endsWith("robots.txt") ? "" : html),
  });
  const marker =
    '<script src="https://cdn11.bigcommerce.com/store/catalogue.js"></script>';
  const selected = await detect({ origin }, home(marker));
  assert.equal(selected.platform, "bigcommerce");
  const advertised = await detect(
    { origin: "https://other-brand.example" },
    home(marker + '<link rel="product-feed" href="/feed">'),
  );
  assert.equal(advertised.feed, "https://other-brand.example/feed");
  const check = await page({ origin, ...selected }, null, async (_, url) => {
    assert.equal(url, origin + "/xmlsitemap.php");
    return {
      buffer: Buffer.from(
        "<sitemapindex><sitemap><loc>/products.xml</loc></sitemap></sitemapindex>",
      ),
    };
  });
  assert.deepEqual(JSON.parse(check.next).maps, [origin + "/products.xml"]);
});
