const test = require("node:test");
const assert = require("node:assert/strict");
const { snapshot, nextRun } = require("../utils/partner/inventory");
test("IST wall clock survives downtime and never drifts after a late finish", () => {
  for (const [at, due] of [
    ["2026-12-12T21:29:59Z", "2026-12-12"],
    ["2026-12-12T21:30:00Z", "2026-12-13"],
    ["2026-12-15T03:15:00Z", "2026-12-15"],
  ])
    assert.equal(
      nextRun(1440, Date.parse(at)).toISOString(),
      due + "T21:30:00.000Z",
    );
  assert.equal(nextRun(0), null);
  for (const n of [5, 15, 30, 60, 360, 720])
    assert.equal(nextRun(n, 123).valueOf(), 123 + n * 60000);
});
test("independent colour, size, full outage, stable sold-out status and restock", () => {
  const fields = (a, b, c) => ({
    stock: a + b + c,
    variants: { Red: { M: a, L: b }, Black: { M: c } },
    variantPrices: [
      { color: "Red", size: "M" },
      { color: "Red", size: "L" },
      { color: "Black", size: "M" },
    ],
  });
  const first = snapshot(fields(10, 1, 2));
  const changed = snapshot(fields(3, 0, 2), first.inventory);
  assert.equal(changed.inventory.state, "partial");
  assert.equal(changed.inventory.options[0].count, 3);
  assert.equal(changed.changes.length, 1);
  const colour = snapshot(fields(0, 0, 2), changed.inventory);
  assert.equal(colour.inventory.sold, 2);
  const out = snapshot(fields(0, 0, 0), colour.inventory);
  assert.equal(out.inventory.state, "out");
  assert.deepEqual(snapshot(fields(0, 0, 0), out.inventory).changes, []);
  const restock = snapshot(fields(1, 1, 2), out.inventory);
  assert.equal(restock.restocked, true);
  assert.equal(restock.inventory.state, "in");
});
test("an availability flag never creates a quantity", () => {
  const { availabilityOnly } = require("../utils/partner/inventory");
  const result = availabilityOnly({
    variants: [{ availability: false }, { availability: true }],
  });
  assert.equal(result.state, "partial");
  assert.deepEqual(
    result.options.map((v) => v.count),
    [0, null],
  );
});

test("public offers distinguish unknown quantities, outages and restocks by stable variant ID", () => {
  const { availabilityOnly } = require("../utils/partner/inventory");
  const data = (a, b) => ({
    variants: [
      { id: 1, availability: a },
      { id: 2, availability: b },
    ],
  });
  const out = availabilityOnly(data(false, false));
  assert.equal(out.state, "out");
  const again = availabilityOnly(data(false, false), out);
  assert.equal(again.changes.length, 0);
  const back = availabilityOnly(data(true, false), again);
  assert.equal(back.restock, true);
  assert.equal(back.options[0].count, null);
  assert.equal(availabilityOnly(data(undefined, true)).state, "unknown");
});
