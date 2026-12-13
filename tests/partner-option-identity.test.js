"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { shopify, liveProduct } = require("../utils/partner/adapters");
const { normalized } = require("../utils/partner/product");
const { verifyPartnerItems } = require("../utils/partner/checkout");
const { Listing, Connection, Failure } = require("../models/PartnerImport");
const Supplier = require("../models/Supplier");

const source = {
  platform: "shopify",
  origin: "https://example.com",
  currency: "INR",
  priceMode: "smart99",
  dispatchConfirmed: true,
  repairEnabled: true,
  statusSales: true,
  brand: "Fixture",
};
const response = (data) => ({ buffer: Buffer.from(JSON.stringify(data)) });

test("A missing third Shopify axis holds the product rather than collapsing the offer", () => {
  const item = {
    id: 44,
    title: "Training Shoes",
    options: [{ name: "Size" }, { name: "Color" }, { name: "Pack" }],
    variants: [
      {
        id: 111,
        option1: "UK 8.5",
        option2: "Black",
        option3: "",
        price: "500",
        available: true,
      },
    ],
    images: [{ src: "/img.jpg" }],
    handle: "trainer",
  };
  assert.throws(
    () => normalized(shopify(item, source), source),
    /complete variant/,
  );
  item.variants[0].option3 = "Pair";
  const row = shopify(item, source);
  assert.equal(row.variants[0].size, "UK 8\u20245 / Pair");
  assert.equal(row.variants[0].color, "Black");
  assert.equal(normalized(row, source).fields.variantPrices.length, 1);
  const legacy = shopify(item, { ...source, repairEnabled: false });
  assert.equal(legacy.variants[0].size, "UK 8.5");
});

test("Shopify Admin applies the same decimal label to the photo and the selected option", async () => {
  const connection = { ...source, platform: "shopify-admin" };
  const product = {
    id: "gid://shopify/Product/4",
    title: "Shaker Bottle",
    options: [{ name: "Style" }, { name: "Capacity" }],
    vendor: "Sample",
    onlineStoreUrl: "https://example.com/p",
    images: { nodes: [{ url: "/a.png" }], pageInfo: {} },
    variants: {
      nodes: [
        {
          id: "gid://shopify/ProductVariant/4",
          price: "500",
          inventoryQuantity: 3,
          selectedOptions: [
            { name: "Capacity", value: "1.5L" },
            { name: "Style", value: "2.5" },
          ],
          image: { url: "/a.png" },
        },
      ],
      pageInfo: {},
    },
  };
  const read = () =>
    liveProduct(connection, { externalId: product.id }, async () =>
      response({ data: { shop: { currencyCode: "INR" }, product } }),
    );
  const { fields } = normalized(await read(), connection);
  assert.equal(fields.colorImages[0].color, "2\u20245");
  assert.deepEqual(fields.colors, ["2\u20245"]);
  assert.deepEqual(fields.sizes, ["1\u20245L"]);
  product.variants.nodes[0].selectedOptions.shift();
  assert.equal((await read()).unsupported, true);
});

function mockListing(t, connection, row) {
  const query = (value) => ({
    select() {
      return this;
    },
    session() {
      return this;
    },
    lean: async () => value,
  });
  t.mock.method(Listing, "findById", () =>
    query({ externalId: String(row.id), connection: "test", source: row }),
  );
  t.mock.method(Connection, "findById", () => query(connection));
  t.mock.method(Failure, "exists", async () => false);
  t.mock.method(Supplier, "findById", () =>
    query({
      status: "active",
      verification: { status: "verified" },
      fulfillment: { dispatchToCustomer: true },
    }),
  );
  return {
    _id: "product",
    partnerListing: "link",
    ...normalized(row, connection).fields,
  };
}

test("WooCommerce checkout rejects changed identity despite matching stock, price and reordered selectors", async (t) => {
  const connection = { ...source, platform: "woocommerce" };
  const item = {
    id: 4,
    name: "Whey",
    type: "variable",
    status: "publish",
    permalink: "https://example.com/p",
    categories: [{ name: "Protein" }],
    images: [{ src: "/p.png" }],
    attributes: ["Weight", "Flavour", "Pack"].map((name) => ({
      name,
      variation: true,
    })),
  };
  const variant = {
    id: 113,
    sku: "VANILLA1",
    attributes: [
      { name: "Flavour", option: "Vanilla" },
      { name: "Pack", option: "2 Pack" },
      { name: "Weight", option: "1kg" },
    ],
    price: "500",
    stock_quantity: 5,
    stock_status: "instock",
    status: "publish",
  };
  const reader = async (_, url) =>
    response(url.includes("variations") ? [variant] : item);
  const row = await liveProduct(
    connection,
    { source: { inventoryUrl: "/p" } },
    reader,
  );
  const product = mockListing(t, connection, row);
  const verify = () =>
    verifyPartnerItems(
      [
        {
          product: "product",
          quantity: 1,
          selectedSize: "1kg / 2 Pack",
          selectedColor: "Vanilla",
          price: 599,
        },
      ],
      [product],
      reader,
    );
  variant.attributes.reverse();
  await verify();
  variant.id = 555;
  await assert.rejects(verify(), { code: "SUPPLIER_RECHECK_REQUIRED" });
  variant.id = 113;
  variant.sku = "DIFFERENT";
  await assert.rejects(verify(), { code: "SUPPLIER_RECHECK_REQUIRED" });
  variant.sku = "VANILLA1";
  variant.stock_quantity = 0;
  await assert.rejects(verify(), /out of stock/);
  variant.stock_quantity = 5;
  variant.attributes.pop();
  assert.equal(
    (await liveProduct(connection, { source: row }, reader)).unsupported,
    true,
  );
});

test("A supplier feed without variant IDs still checks the selected quantity and amount", async (t) => {
  const connection = { ...source, platform: "feed" };
  const row = {
    id: "feed",
    name: "Gym Hoodie",
    url: "https://example.com/hoodie",
    images: ["/a.jpg"],
    variants: [{ size: "S", stock: 2, sourcePrice: 500 }],
    inventoryUrl: "/inventory",
    fulfillmentReady: true,
  };
  const product = mockListing(t, connection, row);
  const check = (quantity) =>
    verifyPartnerItems(
      [{ product: "product", selectedSize: "S", price: 599, quantity }],
      [product],
      async () => response(row),
    );
  await check(1);
  await assert.rejects(check(3), { code: "SUPPLIER_RECHECK_REQUIRED" });
  row.variants[0].sourcePrice = 600;
  await assert.rejects(check(1), { code: "SUPPLIER_RECHECK_REQUIRED" });
});
