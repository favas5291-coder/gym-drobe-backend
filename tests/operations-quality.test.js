const test = require("node:test");
const assert = require("node:assert/strict");
const { summarize } = require("../utils/operations/quality");
const { evaluate } = require("../utils/operations/supervisor");

test("checkout sampling separates holds and defects, including a broken second size", () => {
  const row = { _id: "abc", name: "Fixture", price: 699, stock: 1, image: "shirt.jpg" };
  const options = { ...row, sizes: ["M", "S"], colors: ["Black"], variants: { Black: { M: 0, S: 1 } } };
  const controlled = { ...options, variants: { Black: { M: 0, S: 0 } },
    stock: 0, availabilityOptions: [{ color: "Black", size: "M", available: true, remaining: 1 }] };
  const items = [row, options, controlled,
    { ...row, catalogueOnly: true }, { ...row, stock: 0 },
    { ...row, delivery: { available: false } },
    { ...row, image: null }, { ...row, price: 0 },
    { ...options, variants: { Black: { M: 1, S: 1 } }, variantPrices: [
      { size: "M", color: "Black", customerUnitAmount: 69900 },
    ] },
  ];
  const before = structuredClone(items);
  const result = summarize(items, new Date());
  assert.deepEqual(items, before);
  assert.equal(result.checked, 9);
  assert.equal(result.held, 3);
  assert.equal(result.eligible, 3);
  assert.equal(result.defects, 3);
  assert.match(result.examples[2].reason, /price/);
  for (const item of result.examples)
    assert.deepEqual(Object.keys(item).sort(), ["name", "productId", "reason"]);
});

test("supervisor tracks payment and quality regressions without exposing received messages", () => {
  const when = new Date();
  const first = evaluate({ payments: ["private"], quality: [true] }, null, when);
  assert.deepEqual(first.issues.map(x => x.code), ["payments", "quality"]);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  assert.deepEqual(evaluate({}, first, when).cleared, ["payments", "quality"]);
});
