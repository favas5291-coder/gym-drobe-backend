const test = require("node:test");
const assert = require("node:assert/strict");
const { indexRows, batchEnd } = require("../utils/partner/batch");
const origin = "https://brand.example.com";

test("worker batches bound row count and payload without skipping large records", () => {
  assert.equal(batchEnd(Array(40).fill({ id: "a" }), 3, 40), 28);
  const huge = { description: "x".repeat(512 * 1024) };
  assert.equal(batchEnd([{}, huge, {}], 0, 3), 1);
  assert.equal(batchEnd([{}, huge, {}], 1, 3), 2);
  assert.equal(batchEnd([{}, huge, {}], 2, 3), 3);
});

test("overlapping canonical URLs, identities and variant SKUs require ordered processing", () => {
  const first = { id: 0, url: "/a/", variants: [{ sku: "SKU-A" }] };
  for (const overlap of [
    { id: 0, url: "/other" },
    { id: 1, url: "/a?utm_source=shop" },
    { id: 2, sku: "sku-a" },
  ]) {
    assert.throws(() => indexRows([first, overlap], origin), /overlapping/);
  }
  const data = indexRows([first, { url: "/b?utm_source=shop" }], origin);
  assert.deepEqual(
    data.map((v) => v.id),
    ["0", origin + "/b"],
  );
});

test("invalid identifiers cannot merge separate products under a coerced key", () => {
  for (const id of [{ id: 1 }, [], true, 2 ** 53]) {
    assert.throws(() => indexRows([{ id, url: "/a" }], origin), /identity/);
  }
});
