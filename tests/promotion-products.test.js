"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Product = require("../models/Product");
const Supplier = require("../models/Supplier");
const { Listing } = require("../models/PartnerImport");
const { promotionProducts } = require("../utils/promotionProducts");

const id = n => String(n).padStart(24, "0");
const card = (n, extra) => ({
  _id: id(n), name: "Track pants", brand: "Example", isActive: true, price: 699, stock: 1,
  stockStatus: "in-stock", variants: {}, ...extra,
});

function catalogue(t, pages) {
  const seen = [];
  t.mock.method(Product, "aggregate", pipeline => ({
    collation(options) {
      assert.equal(options.strength, 2);
      seen.push(pipeline);
      return pages.shift() || [];
    },
  }));
  return seen;
}

test("invalid or ambiguous selectors never widen to the full catalogue", async () => {
  for (const options of [
    { brand: "" }, { brand: { $ne: null } }, { brand: "Example", productIds: ["invalid"] },
    { brand: "Example", category: ["shirts"] }, { brand: "Example", q: { $gt: "" } },
    { brand: "Example", limit: 101 }, { brand: "Example", productIds: Array(101).fill(id(1)) },
  ]) await assert.rejects(promotionProducts(options), { status: 400 });
});

test("literal picker filters, selected order, exact brand, review totals and no private fields", async t => {
  const seen = catalogue(t, [[
    card(1), card(2, { brand: "Example Pro" }),
    card(3, { purchaseCost: 456, fulfillment: { private: true }, summary: [{ count: 3, average: 4.24 }],
      listComparison: { reference: 79900, savings: 10000, percent: 12, private: true } }),
  ]]);
  const cards = await promotionProducts({
    brand: " example ", category: "Joggers", q: "Pants.*", productIds: [id(3), id(1), id(2), id(3)],
  });
  const match = seen[0][0].$match;
  assert.equal(match.brand, "example");
  assert.equal(match.category, "Joggers");
  assert.equal(match.isActive, true);
  assert.equal(match.catalogueOnly.$ne, true);
  assert.equal(match.partnerArchived.$ne, true);
  assert.equal(match.$or[0].name.test("Pants."), false);
  assert.equal(match.$or[0].name.test("Pants.*"), true);
  assert.deepEqual(match._id.$in.map(String), [id(3), id(1), id(2)]);
  assert.deepEqual(cards.map(row => row.id), [id(3), id(1)]);
  assert.equal(cards[0].rating, 4.2);
  assert.equal(cards[0].reviewCount, 3);
  assert.equal(cards[0].listComparison.percent, 12);
  assert.doesNotMatch(JSON.stringify(cards), /purchaseCost|fulfillment|private/);
});

test("dynamic picks continue after withdrawn stock and never replace a fixed selection", async t => {
  const lost = Array.from({ length: 24 }, (_, i) => card(i + 1, { stock: 0 }));
  const seen = catalogue(t, [lost, [
    card(25, { delivery: { available: false } }), card(26, { catalogueOnly: true }),
    card(27, { partnerArchived: true }), card(28, { isActive: false }), card(29),
  ], [card(30, { stock: 0 })]]);
  const rows = await promotionProducts({ brand: "Example", limit: "1" });
  assert.equal(rows[0].id, id(29));
  assert.equal(seen[1][0].$match._id.$gt, id(24));
  assert.deepEqual(await promotionProducts({ brand: "Example", productIds: [id(30)] }), []);
  assert.equal(seen.length, 3);
});

test("one verified, unreserved option qualifies only with a current matching import and dispatch", async t => {
  const supplier = id(901);
  const sid = id(902);
  const imported = card(31, {
    supplier, partnerListing: sid, stock: 0, sizes: ["M", "L"], variants: { M: 0, L: 0 },
    availabilityOptions: [
      { size: "M", color: "", available: true, remaining: 0 },
      { size: "L", color: "", available: true, remaining: 1 },
    ],
    variantPrices: [
      { size: "M", customerUnitAmount: 69900, mrpUnitAmount: 79900 },
      { size: "L", customerUnitAmount: 69900, mrpUnitAmount: 79900, supplierCost: 999 },
    ],
  });
  catalogue(t, Array.from({ length: 8 }, () => [imported]));
  let partner = { _id: sid, product: imported._id, lastVerified: new Date(), shop: { supplier, statusSales: true } };
  const fulfillment = { dispatchToCustomer: true };
  t.mock.method(Supplier, "aggregate", () => [{ _id: supplier, fulfillment }]);
  t.mock.method(Listing, "aggregate", pipeline => {
    assert.equal(pipeline[0].$match.publicationHold.$ne, true);
    assert.equal(pipeline[0].$match.discontinued.$ne, true);
    assert.ok(pipeline.some(stage => stage.$match?.["failures.0"]?.$exists === false));
    return partner ? [partner] : [];
  });
  const read = () => promotionProducts({ brand: "Example" });
  const rows = await read();
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /supplier|partnerListing|marketplaceCommercial|lastVerified/);
  imported.variantPrices[1].mrpUnitAmount = null;
  assert.deepEqual(await read(), []);
  imported.variantPrices[1].mrpUnitAmount = 69899;
  assert.deepEqual(await read(), []);
  imported.variantPrices[1].mrpUnitAmount = 79900;
  fulfillment.dispatchToCustomer = false;
  assert.deepEqual(await read(), []);
  fulfillment.dispatchToCustomer = true;
  partner.lastVerified = new Date(0);
  assert.deepEqual(await read(), []);
  partner.lastVerified = new Date();
  partner.product = id(32);
  assert.deepEqual(await read(), []);
  partner = null;
  assert.deepEqual(await read(), []);
});
