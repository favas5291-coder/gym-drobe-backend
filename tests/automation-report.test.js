const assert = require("node:assert/strict");
const test = require("node:test");
const {
  activity,
  reportPeriod,
  reportText,
} = require("../utils/partner/automationReport");

test("daily windows are contiguous at 04:00 India time, including late worker starts", () => {
  const end = Date.parse("2026-12-12T22:30:00Z");
  const a = reportPeriod(end - 1),
    b = reportPeriod(end);
  assert.equal(a.key, "2026-12-12");
  assert.equal(b.key, "2026-12-13");
  assert.equal(+b.start, +a.end);
  assert.equal(+b.end, end);
  assert.deepEqual(reportPeriod(end + 15 * 3600000), b);
});

test("count distinct affected products and options, ignoring sale metadata, images and duplicate events", async () => {
  const product = (price, count, available) => ({
    price: 499,
    stock: count,
    variants: { Black: { M: count } },
    availabilityOptions: [{ size: "L", color: "Black", available }],
    variantPrices: [
      { size: "M", color: "Black", customerUnitAmount: price },
      { size: "L", color: "Black", customerUnitAmount: 49900 },
    ],
  });
  const before = product(59900, 3, false),
    after = product(69900, 1, true);
  const events = [
    { listing: 1, type: "imported", after: { ...before, isActive: true } },
    { listing: 1, type: "updated", before, after },
    { listing: 1, type: "restocked" },
    { listing: 1, type: "variant-out" },
    { listing: 2, type: "sold-out" },
    {
      listing: 3,
      type: "updated",
      before,
      after: {
        ...before,
        image: "a",
        variantPrices: before.variantPrices.slice().reverse(),
      },
    },
    {
      listing: 4,
      type: "updated",
      before: { isActive: false },
      after: { isActive: true },
    },
  ];
  assert.deepEqual(await activity([...events, ...events]), {
    published: 2,
    prices: 1,
    stock: 2,
    restocked: 1,
    soldOut: 1,
    variants: 2,
  });
});

test("daily report delivery never includes unrelated private fields", () => {
  const text = reportText({
    start: 0,
    end: 86400000,
    generated: 86400001,
    status: "Review products",
    products: 90,
    attention: 89,
    supplierEmail: "secret@example.test",
    buyPrice: 12345,
  });
  assert.match(text, /Products needing attention — 89/);
  assert.doesNotMatch(text, /secret|12345/);
});
