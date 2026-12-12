const test = require("node:test");
const assert = require("node:assert/strict");
const { shopify, liveProduct } = require("../utils/partner/adapters");
const { normalized } = require("../utils/partner/product");
const {
  getVariantStock,
  reserveVariantStock,
  restoreVariantStock,
} = require("../utils/orderInventory");
const source = {
  origin: "https://example.com",
  currency: "INR",
  platform: "shopify",
  statusSales: true,
  repairEnabled: true,
  priceMode: "smart99",
  autoOffers: true,
  dispatchConfirmed: true,
};
const data = {
  id: 10,
  handle: "hoodie",
  title: "Wash Hoodie",
  vendor: "Fixture",
  tags: ["For women"],
  images: [{ src: "/a.png" }],
  options: [{ name: "Color" }, { name: "Size" }],
  variants: ["S", "M"].map((option2, i) => ({
    id: 11 + i,
    price_currency: "INR",
    price: "1699.00",
    compare_at_price: "2199.00",
    option1: "grey",
    option2,
    available: i === 1,
  })),
};
const fields = (p = data, c = source) => normalized(shopify(p, c), c).fields;
test("repair preserves hidden quantity, disables sold-out options and consumes a distinct allowance", () => {
  const p = fields();
  assert.equal(p.stock, 0);
  assert.equal(p.category, "Hoodies");
  assert.equal(p.gender, "women");
  assert.equal(p.price, 1799);
  assert.equal(p.variantPrices[1].mrpUnitAmount, null);
  assert.equal(getVariantStock(p, "S", "grey"), 0);
  assert.equal(getVariantStock(p, "M", "grey"), 1);
  assert.throws(() => reserveVariantStock(p, 2, "M", "grey"));
  reserveVariantStock(p, 1, "M", "grey");
  assert.equal(getVariantStock(p, "M", "grey"), 0);
  assert.throws(() => reserveVariantStock(p, 1, "M", "grey"));
  restoreVariantStock(p, 1, "M", "grey");
  assert.equal(getVariantStock(p, "M", "grey"), 1);
  assert.equal(p.stock, 0);
});
test("no permission, unknown status, invalid stock, no migration and exact quantity precedence", () => {
  assert.equal(
    getVariantStock(
      fields(data, { ...source, statusSales: false }),
      "M",
      "grey",
    ),
    0,
  );
  assert.throws(
    () =>
      fields(data, {
        ...source,
        repairEnabled: false,
        defaultCategory: "Hoodies",
      }),
    /quantity unknown/,
  );
  const one = (over) => ({
    ...data,
    variants: [{ ...data.variants[1], ...over }],
  });
  assert.throws(() => fields(one({ available: undefined })), /unknown/);
  assert.throws(() => fields(one({ inventory_quantity: -1 })));
  for (const n of [0, 3, 10])
    assert.equal(
      getVariantStock(fields(one({ inventory_quantity: n })), "M", "grey"),
      n,
    );
});
test("product and variant MRP evidence caps prices, including when the feed supplies a lower ceiling", () => {
  const c = { ...source, verifiedMrps: { p_10: 2100, v_12: 1900 } };
  assert.deepEqual(
    fields(data, c).variantPrices.map((v) => v.mrpUnitAmount),
    [210000, 190000],
  );
  assert.throws(
    () => fields(data, { ...c, verifiedMrps: { p_10: 1700 } }),
    /MRP/,
  );
  const raw = shopify(data, c);
  raw.variants[1].mrp = 1500;
  assert.throws(() => normalized(raw, c), /MRP/);
});
test("extra variant dimensions are preserved, unresolved collisions cannot publish", () => {
  const p = {
    ...data,
    product_type: "Perfume",
    options: [{ name: "Color" }, { name: "ML" }],
    variants: data.variants.map((v, i) => ({
      ...v,
      option2: i ? "100ml" : "50ml",
    })),
  };
  assert.deepEqual(fields(p).sizes, ["50ml", "100ml"]);
  assert.throws(
    () => fields({ ...p, variants: [p.variants[0], p.variants[0]] }),
    /Ambiguous/,
  );
});
test("fresh Shopify verification matches product, currency, IDs, availability, minimum quantity and paise", async () => {
  const product = {
    ...data,
    variants: data.variants.map(({ available, ...v }) => v),
  };
  const verify = (over = {}, id = 10) =>
    liveProduct(source, { source: shopify(data, source) }, async (_, path) => ({
      buffer: Buffer.from(
        JSON.stringify(
          path.endsWith(".json")
            ? { product }
            : {
                id,
                variants: data.variants.map((v) => ({
                  ...v,
                  price: 169900,
                  ...over,
                })),
              },
        ),
      ),
    }));
  assert.deepEqual(
    (await verify()).variants.map((v) => v.availability),
    [false, true],
  );
  for (const bad of [
    { price: 1699 },
    { id: 0 },
    { available: undefined },
    { quantity_rule: { min: 2 } },
    { requires_selling_plan: true },
  ])
    await assert.rejects(verify(bad));
  await assert.rejects(verify({}, 9));
});

test("subdaily scans include processing time, slow scans back off, IST and manual preserved", () => {
  const { afterScan, nextRun } = require("../utils/partner/inventory");
  const start = new Date("2026-12-12T12:00:00Z"),
    now = +start + 150000;
  assert.equal(+afterScan(5, start, now), +start + 300000);
  assert.equal(+afterScan(5, start, now + 300000), now + 330000);
  assert.equal(afterScan(0, start, now), null);
  assert.deepEqual(afterScan(1440, start, now), nextRun(1440, now));
});
test("explicit INR MRP is independent of a Shopify comparison", () => {
  const p = fields({ ...data, mrp: 1900 });
  assert.equal(p.variantPrices[0].mrpUnitAmount, 190000);
  assert.equal(p.variantPrices[0].comparison, undefined);
  assert.throws(() => fields({ ...data, mrp: 1700 }), /MRP/);
});
