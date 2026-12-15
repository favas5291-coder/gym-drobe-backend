"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { missing, answers } = require("../routes/supplierPriceRoutes");

const source = {
  platform: "shopify",
  origin: "https://brand.example",
  mrpRequired: true,
};
const row = {
  externalId: "123",
  canonical: "https://brand.example/p?accessToken=secret",
  source: {
    id: "123",
    name: "Shirt",
    images: ["https://cdn.shopify.com/shirt.jpg?token=private"],
    supplierCost: 123,
    inventoryUrl: "https://brand.example/admin",
    gatewayFee: 50,
    variants: [
      { id: "v1", color: "Black", size: "M", sku: "SKU-1" },
      { id: "v2", mrp: 499, sku: "SKU-2" },
      { id: "v3", sku: "SKU-3" },
      { id: "v4", sku: "SKU-4" },
    ],
  },
};
test("supplier request excludes approved and ambiguous keys and contains only safe product information", async () => {
  const rows = await missing({ ...source, verifiedMrps: { v_v3: 500 } }, [
    row,
    { externalId: "alt", source: { variants: [{ id: "v4", mrp: 899 }] } },
    {
      externalId: "skip",
      source: { id: "skip" },
      overrides: { unpublish: true },
    },
  ]);
  assert.deepEqual(rows, [
    {
      key: "p_123",
      name: "Shirt",
      url: "https://brand.example/p",
      image: "https://cdn.shopify.com/shirt.jpg",
      variants: [
        {
          key: "v_v1",
          sku: "SKU-1",
          size: "M",
          color: "Black",
          option: "Black M",
        },
      ],
    },
  ]);
});
test("supplier requests exclude exempt products, unsupported image URLs and private feed URLs", async () => {
  const rows = await missing({ ...source, feed: row.canonical }, [
    {
      ...row,
      source: { name: "Simple", images: ["https://unrelated.example/img"] },
    },
  ]);
  assert.equal(rows[0].image, "");
  assert.equal(rows[0].url, "");
  assert.equal(answers(rows, "p_123,100"), "p_123,100");
  assert.deepEqual(
    await missing(
      {
        ...source,
        mrpPolicy: {
          mode: "exempt",
          scope: "products",
          ids: ["123"],
          evidence: "document",
          confirmedAt: Date.now() - 100,
          until: Date.now() + 100000,
        },
      },
      [row],
    ),
    [],
  );
});
test("only unique, requested identifiers and positive INR amounts may be submitted", async () => {
  const rows = await missing(source, [row]);
  assert.equal(
    answers(rows, "v_v1,999.99\nv_v4,1200"),
    "v_v1,999.99\nv_v4,1200",
  );
  for (const input of [
    undefined,
    [],
    {},
    null,
    "",
    "p_123,1",
    "v_v2,100",
    "v_v1,0",
    "v_v1,500,700",
    "v_v1,500\nv_v1,700",
    "v_v4,123.456",
    "v_v1,=1+1",
    "v_v1,1e5",
    "v_v4,123456789",
  ])
    assert.equal(answers(rows, input), null);
});

test("supplier rows use only matching variant photographs from authorized hosts", async () => {
  const item = {
    ...row,
    source: {
      ...row.source,
      colorImages: [
        { color: "White", images: ["https://brand.example/white.jpg"] },
        { color: "Black", images: ["https://brand.example/black.jpg?v=1"] },
      ],
    },
  };
  const data = await missing(source, [item]);
  assert.equal(data[0].variants[0].image, "https://brand.example/black.jpg");
  assert.equal(data[0].variants[1].image, undefined);
});

test("the export for a linked listing ignores staged MRPs and new variant IDs", async () => {
  const report = {excluded:0, incomplete:0};
  const listing = {
    ...row, product: "linked",
    source: {...row.source, variants: [row.source.variants[0]]},
    prepared: {raw:{...row.source, variants:[
      {...row.source.variants[0], mrp:999}, {id:"staged",sku:"STAGED"},
    ]}},
  };
  const current = await missing(source, [listing], report);
  assert.deepEqual(current[0].variants.map(v => v.sku), ["SKU-1"]);
  assert.equal(report.incomplete, 1);
  const draft = await missing(source, [listing]);
  assert.deepEqual(draft[0].variants.map(v => v.sku), ["STAGED"]);
  assert.deepEqual(await missing(source, [{...listing,source:null}], report), []);
  assert.equal(report.incomplete, 2);
});
