"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { galleries, enrich, complete } = require("../utils/partner/media");
const { shopify, page } = require("../utils/partner/adapters");
const { normalized } = require("../utils/partner/product");
const { selectedProductImage } = require("../utils/productImages");

const source = {
  platform: "shopify",
  origin: "https://test-photography.example",
  repairEnabled: true,
  mrpRequired: true,
  priceMode: "smart99",
  currency: "INR",
  dispatchConfirmed: true,
};
const root = "https://cdn.shopify.com/";
const brown = root + "brown.jpg";
const black = root + "black.jpg";
const alternate = root + "side.jpg";
const cap = {
  id: 5,
  title: "Signature Cap",
  handle: "cap",
  vendor: "Test",
  mrp: "799",
  options: [{ name: "Colour" }],
  variants: [
    {
      id: 301,
      option1: "Brown",
      price: "349",
      inventory_quantity: 5,
      image_id: 1,
    },
    {
      id: 302,
      option1: "Black",
      price: "349",
      inventory_quantity: 1,
      featured_image: { id: 2, src: black, alt: "color_Black", product_id: 5 },
    },
  ],
  images: [
    { id: 1, src: brown, variant_ids: [301] },
    { id: 2, src: black, variant_ids: [302] },
    { id: 3, src: alternate },
  ],
};
const detail = {
  id: 5,
  media: [
    { media_type: "image", src: brown, alt: "color_Brown" },
    { media_type: "image", src: alternate, alt: "COLOR_black" },
    { media_type: "image", src: black, alt: "color_Black" },
    { media_type: "image", src: root + "other.jpg", alt: "color_Black" },
    {
      media_type: "video",
      sources: [{ url: root + "video.mp4", mime_type: "video/mp4" }],
    },
  ],
};
test("Shopify variant IDs and selected photos persist to order images and don't alter the general gallery or price", () => {
  const row = shopify(cap, source);
  assert.equal(complete(row, { ...detail, id: 12 }), false);
  assert.deepEqual(row.colorImages, [
    { color: "Brown", images: [brown] },
    { color: "Black", images: [black] },
  ]);
  assert.equal(complete(row, detail), true);
  const { fields } = normalized(row, source);
  assert.equal(fields.price, 499);
  assert.equal(selectedProductImage(fields, "Black"), black);
  assert.equal(selectedProductImage(fields, "Brown"), brown);
  assert.deepEqual(fields.colorImages[1].images, [black, alternate]);
  assert.deepEqual(fields.images, [brown, black, alternate]);
  assert.equal(fields.videoUrl, root + "video.mp4");
});
test("Unlabelled, conflicting, cross-product and unapproved gallery images are never assigned", () => {
  const options = [
    {
      id: 1,
      color: "Blue",
      featured_image: { src: "wrong", alt: "color_Black" },
    },
    { id: 2, color: "Black", featured_image: { src: "other", product_id: 20 } },
  ];
  assert.deepEqual(
    galleries(
      options,
      [
        { src: "unlabelled" },
        { src: "unknown", variant_ids: [81] },
        { src: "ambiguous", variant_ids: [1, 2] },
        { src: "fallback", alt: "displays a blue cap" },
        { src: "valid", variant_ids: [2] },
      ],
      1,
    ),
    [{ color: "Black", images: ["valid"] }],
  );
  const row = shopify(cap, source);
  row.colorImages[1].images = ["https://other.example/wrong.jpg"];
  assert.throws(() => normalized(row, source), /media host/);
});
test("Variants of the same colour aggregate across sizes with no repeated images", () => {
  const offers = [
    { color: "Red", size: "S", image: { url: "a" } },
    { color: "Red", size: "M", images: ["a", "b"] },
    { color: "Teal Blue", size: "M", image: "c" },
  ];
  assert.deepEqual(galleries(offers), [
    { color: "Red", images: ["a", "b"] },
    { color: "Teal Blue", images: ["c"] },
  ]);
  assert.deepEqual(
    galleries([{ color: "Red", images: Array(50).fill("one") }]),
    [{ color: "Red", images: ["one"] }],
  );
});
test("Only permitted, matching gallery metadata is fetched, cached and reused on the next sync", async () => {
  const row = shopify(cap, source);
  let cache = [],
    reads = 0;
  const Listing = {
    find: () => ({ select: () => ({ lean: async () => cache }) }),
  };
  const reader = async (_s, url, types, opts) => {
    assert.ok(opts.anonymous);
    if (url.endsWith("robots.txt"))
      return { buffer: Buffer.from("User-agent: *\nAllow: /\n") };
    reads++;
    assert.equal(url, source.origin + "/products/cap.js");
    return { buffer: Buffer.from(JSON.stringify(detail)) };
  };
  const missing = shopify({ ...cap, mrp: null, id: 9, handle: "held" }, source);
  await enrich(source, [missing, row], reader, Listing);
  assert.equal(reads, 1);
  assert.equal(missing.mediaRevision, undefined);
  assert.equal(row.colorImages[1].images.length, 2);
  cache = [{ externalId: "5", source: row }];
  const again = shopify(cap, source);
  await enrich(source, [again], reader, Listing);
  assert.equal(reads, 1);
  assert.deepEqual(again, row);
});
test("Shopify Admin follows gallery cursors and binds variant photos", async () => {
  const p = {
    id: "gid://shopify/Product/5",
    title: "Cap",
    onlineStoreUrl: source.origin + "/cap",
    options: [{ name: "Color" }],
    images: {
      nodes: [{ url: brown }],
      pageInfo: { hasNextPage: true, endCursor: "more" },
    },
    variants: {
      nodes: [
        {
          id: "v1",
          selectedOptions: [{ name: "Color", value: "Black" }],
          image: { url: black },
        },
      ],
      pageInfo: { hasNextPage: false },
    },
  };
  const reader = async (_s, _url, _t, { graphql }) => ({
    buffer: Buffer.from(
      JSON.stringify({
        data:
          graphql.variables.cursor === "more"
            ? {
                product: {
                  images: {
                    nodes: [
                      { url: black, altText: "color_black" },
                      { url: alternate, altText: "color_black" },
                    ],
                    pageInfo: { hasNextPage: false },
                  },
                },
              }
            : {
                shop: { currencyCode: "INR" },
                products: { nodes: [p], pageInfo: { hasNextPage: false } },
              },
      }),
    ),
  });
  const { rows } = await page(
    { ...source, platform: "shopify-admin" },
    null,
    reader,
  );
  assert.deepEqual(rows[0].images, [brown, black, alternate]);
  assert.deepEqual(rows[0].colorImages, [
    { color: "Black", images: [black, alternate] },
  ]);
});

test("CSV and XML price lists preserve explicit colour photograph arrays", () => {
  const { decodeRows } = require("../utils/partner/adapters");
  const groups = [{ color: "Red", images: ["/red.png"] }];
  const json = JSON.stringify(groups);
  const csv = 'id,colorImages\n1,"' + json.replaceAll('"', '""') + '"';
  const xml =
    "<products><product><id>1</id><colorImages>" +
    json +
    "</colorImages></product></products>";
  for (const [type, body] of [
    ["text/csv", csv],
    ["application/xml", xml],
  ]) {
    assert.deepEqual(
      decodeRows(Buffer.from(body), type).rows[0].colorImages,
      groups,
    );
  }
});
