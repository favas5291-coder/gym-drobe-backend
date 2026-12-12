const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  comparison,
  snapshot,
  active,
  structuredList,
} = require("../utils/partner/offers");
const { normalized } = require("../utils/partner/product");
const { getDiscountedPrice } = require("../utils/orderPricing");
const rule = {
  currency: "INR",
  priceMode: "smart99",
  autoOffers: true,
  origin: "https://example.org",
};
const row = {
  brand: "Test",
  category: "Bag",
  name: "Training bag",
  url: "/bag",
  images: ["/bag.jpg"],
  stock: 1,
};
test("all specified offers use the customer price once, with integer savings and floor percentages", () => {
  for (const [regularPrice, sourcePrice, price, pct] of [
    [2199, 1699, 1799, 18],
    [1999, 1499, 1599, 20],
    [1699, 1299, 1399, 17],
    [1599, 1199, 1299, 18],
    [1499, 999, 1099, 26],
    [999, 500, 599, 40],
    [1299, 799, 899, 30],
    [2999, 1999, 2099, 30],
    [3999, 2499, 2599, 35],
    [5999, 3999, 4099, 31],
  ]) {
    const { fields } = normalized({ ...row, regularPrice, sourcePrice }, rule);
    const v = fields.variantPrices[0];
    assert.equal(v.mrpUnitAmount, null);
    assert.equal(getDiscountedPrice(fields), price);
    assert.equal(v.comparison.savings, (regularPrice - price) * 100);
    assert.equal(v.comparison.percent, pct);
    assert.equal(v.comparison.badge, true);
  }
});
test("expiry, invalid reference, low reference, above MRP and missing variant evidence fail closed", () => {
  const v = {
    sourcePrice: 500,
    regularPrice: 799,
    saleEnd: "2027-02-01T00:00:00Z",
  };
  const end = Date.parse(v.saleEnd);
  assert.equal(active({}, v, end), false);
  assert.equal(comparison({}, v, rule, 59900, end), null);
  for (const p of [
    { regularPrice: 599 },
    { regularPrice: "oops" },
    { mrp: 699 },
    { saleStart: "bad" },
    { regularPrice: null },
  ]) {
    assert.equal(
      comparison({ regularPrice: 999 }, { ...v, ...p }, rule, 59900, end - 1),
      null,
    );
  }
  assert.equal(
    structuredList({
      priceSpecification: {
        priceType: "https://schema.org/StrikethroughPrice",
        price: 799,
      },
    }),
    799,
  );
  assert.equal(
    comparison({}, v, { ...rule, minBadge: 40 }, 59900, end - 1).badge,
    false,
  );
});
test("order snapshots use selected variant and expire independently", () => {
  const { fields } = normalized(
    {
      ...row,
      variants: [
        { size: "S", sourcePrice: 500, regularPrice: 999, stock: 2 },
        { size: "L", sourcePrice: 799, regularPrice: 1299, stock: 1 },
      ],
    },
    rule,
  );
  fields.offerUntil = 1000;
  assert.equal(getDiscountedPrice(fields, "L", ""), 899);
  assert.deepEqual(snapshot(fields, "L", "", 999), { brandListPaise: 129900 });
  assert.deepEqual(snapshot(fields, "S", "", 1000), {});
  assert.deepEqual(snapshot(fields, "M", "", 999), {});
});
test("product reminder only quotes the chosen current variant", () => {
  const { fields } = normalized(
    {
      ...row,
      variants: [
        { size: "S", sourcePrice: 1699, regularPrice: 2199, stock: 1 },
      ],
    },
    rule,
  );
  const { reminder } = require("../utils/partner/offers");
  fields.offerUntil = Date.now() + 60000;
  assert.equal(
    reminder(fields, { size: "S", colour: "" }),
    "₹1,799 · Brand list price ₹2,199 · Save ₹400",
  );
  assert.equal(reminder(fields, { size: "L", colour: "" }), "");
});
