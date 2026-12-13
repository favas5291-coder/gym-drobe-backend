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

test("same-row matches across ID, URL and option SKU are safe, conflicting rows split", () => {
  const { matchListings } = require("../utils/partner/batch");
  const saved = {
    externalId: "1",
    canonical: origin + "/one",
    identityKeys: ["sku:A", "sku:B"],
  };
  const incoming = () =>
    indexRows(
      [
        { id: "1", url: "/one", variants: [{ sku: "a" }, { sku: "b" }] },
        { id: "2", sku: "C" },
      ],
      origin,
    );
  const rows = incoming();
  matchListings(rows, [saved]);
  assert.equal(rows[0].listing, saved);
  assert.equal(rows[1].listing, undefined);
  assert.throws(
    () =>
      matchListings(incoming(), [
        saved,
        { externalId: "3", identityKeys: ["sku:A"] },
      ]),
    /Conflicting/,
  );
  assert.throws(
    () => matchListings(incoming(), [{ ...saved, identityKeys: ["sku:C"] }]),
    /overlapping/,
  );
});

test("compact pages coalesce without absorbing a heavy row into an oversized batch", () => {
  const rows = Array.from({ length: 75 }, (_, id) => ({
    id, url: "/item/" + id, variants: [{ sku: "s" + id }],
  }));
  assert.equal(batchEnd(rows, 0, rows.length), 50);
  rows[30].description = "x".repeat(96 * 1024);
  assert.equal(batchEnd(rows, 0, rows.length), 30);
  assert.equal(batchEnd(rows, 30, rows.length), 55);
  rows[3].variants = Array(12).fill({});
  assert.equal(batchEnd(rows, 0, rows.length), 25);
  assert.equal(batchEnd(rows, 65, rows.length), 75);
});
