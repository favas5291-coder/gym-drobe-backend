const { test } = require("node:test"),
  assert = require("node:assert/strict");
const { quote, offerQuote } = require("../utils/partner/pricing");
const { normalized } = require("../utils/partner/product");
const { previewListing } = require("../routes/pricingRoutes");
const rule = {
  priceMode: "smart99",
  currency: "INR",
  origin: "https://partner.example",
  lastSuccess: new Date(),
  mrpRequired: true,
};
const price = (x) => quote({ ...rule, sourcePrice: x });
test("smart minimum and 99 endings for all examples, fractional paise boundaries and repeated quotes", () => {
  for (const [x, y] of [
    [100, 199],
    [200, 299],
    [250, 399],
    [300, 399],
    [350, 499],
    [400, 499],
    [450, 599],
    [500, 599],
    [550, 699],
    [599, 699],
    [600, 699],
    [699, 799],
    [750, 899],
    [800, 899],
    [899, 999],
    [999, 1099],
    [1000, 1099],
    [1299, 1399],
    [1499, 1599],
    [1500, 1599],
    [1999, 2099],
    [2000, 2099],
    [5000, 5099],
    [500.01, 699],
    [499.99, 599],
    [0.01, 199],
  ]) {
    for (let i = 0; i < 4; i++) assert.equal(price(x).sellingPaise, y * 100);
  }
  assert.equal(price(550).adjustmentPaise, 5000);
  for (let n = 1; n < 1000000; n += 37) {
    const q = price((n / 100).toFixed(2));
    assert.equal(q.sellingPaise % 10000, 9900);
    assert.ok(q.markupPaise >= 9900 && q.adjustmentPaise < 10000);
  }
});
test("invalid inputs, price modes, independent selling price and COD", () => {
  for (const p of [0, -1, null, undefined, "1.005", "₹500", "1e3", NaN])
    assert.throws(() => price(p));
  assert.throws(() => quote({ ...rule, sourcePrice: 500, currency: "USD" }));
  assert.throws(() => quote({ ...rule, sourcePrice: 500, mrp: 598 }), /MRP/);
  assert.equal(
    quote({ ...rule, priceMode: "exact99", sourcePrice: 550 }).sellingPaise,
    64900,
  );
  assert.equal(
    quote({
      ...rule,
      priceMode: "fixed",
      fixedAmount: "9.75",
      sourcePrice: 500,
    }).sellingPaise,
    50975,
  );
  assert.equal(
    quote({ ...rule, priceMode: "percentage", markup: 10, sourcePrice: 500 })
      .sellingPaise,
    55000,
  );
  assert.equal(
    quote({ ...rule, priceMode: "manual", override: 456, sourcePrice: 500 })
      .sellingPaise,
    45600,
  );
  assert.throws(() =>
    quote({ ...rule, priceMode: "manual", sourcePrice: 500 }),
  );
  assert.equal(price(500).sellingPaise - 9900, 50000);
});
test("active discounts and stock survive recalculation, contract costs remain separate", () => {
  const row = {
    name: "Shirt",
    url: "/p",
    brand: "Brand",
    category: "Tops",
    images: ["https://partner.example/a.jpg"],
    mrp: 1499,
    variants: [
      {
        sourcePrice: 799,
        regularPrice: 1499,
        supplierCost: 500,
        size: "M",
        stock: 4,
      },
      { sourcePrice: 999, size: "L", stock: 0 },
    ],
  };
  const result = normalized(row, rule);
  assert.deepEqual(
    result.fields.variantPrices.map((v) => v.customerUnitAmount),
    [89900, 109900],
  );
  assert.equal(result.fields.variants.L, 0);
  assert.equal(
    offerQuote(row, row.variants[0], { ...rule, pricingBasis: "supplierCost" })
      .sellingPaise,
    59900,
  );
  assert.equal(
    offerQuote(row, row.variants[0], rule, { price: 675 }).sellingPaise,
    67500,
  );
  row.variants[0].sourcePrice = 400;
  assert.equal(normalized(row, rule).fields.price, 499);
  row.variants[0].sourcePrice = 600;
  assert.equal(normalized(row, rule).fields.price, 699);
  const preview = previewListing(
    { source: row, overrides: { price: 650 } },
    rule,
    rule,
  );
  assert.ok(preview.override);
  assert.equal(preview.options[0].proposed, 65000);
});
