const test = require("node:test");
const assert = require("node:assert/strict");
const { catalogVariants } = require("../utils/marketing/rules");
const product = {
  _id: "6ad26896d8f991271e3d1f99", price: 499, discount: 0, stock: 3,
  colors: ["Black", "Red"], sizes: ["S", "M"],
  variants: { Black: { S: 0, M: 2 }, Red: { S: 1 } },
  variantPrices: [
    { color: "Black", size: "S", customerUnitAmount: 49900 },
    { color: "Black", size: "M", customerUnitAmount: 119900 },
    { color: "Red", size: "S", customerUnitAmount: 99900 },
  ],
  image: "https://www.gymdrobe.com/photo.jpg",
};
test("catalogue feed prices and links identify only real marketplace variants", () => {
  const rows = catalogVariants(product);
  const black = rows.find(row => row.color === "Black" && row.size === "M");
  assert.equal(black.pricePaise, 119900);
  assert.equal(new URL(black.link).searchParams.get("colour"), "Black");
  assert.equal(new URL(black.link).searchParams.get("size"), "M");
  assert.equal(rows.length, 3);
  assert.equal(rows.find(row => row.pricePaise === 49900).availability, "out of stock");
});

test("a stocked variant without an approved customer price cannot enter the feed", () => {
  const missing = { ...product, variantPrices: product.variantPrices.slice(1), variants: { Black: { S: 1, M: 2 } } };
  assert.throws(() => catalogVariants(missing), /approved customer price/);
});

test("legacy products keep their discounted whole-rupee catalogue price", () => {
  const legacy = { ...product, variantPrices: undefined, price: 999, discount: 35 };
  assert.ok(catalogVariants(legacy).every(row => row.pricePaise === 64900));
});
