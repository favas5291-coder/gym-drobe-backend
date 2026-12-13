"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  decide,
  selection,
  reviewMatches,
} = require("../utils/partner/publication");
const { offerQuote } = require("../utils/partner/pricing");
const approved = { autoPublish: true, releaseWhenReady: true };
const item = { applied: { everPublished: true } };
test("a temporary hold is recoverable while an admin archive remains protected", () => {
  const blocked = decide(item, { isActive: true }, approved, {}, "Missing MRP");
  assert.deepEqual(blocked, { state: "blocked", active: false });
  const interrupted = { ...item, publicationState: blocked.state };
  assert.equal(
    decide(interrupted, { isActive: false }, approved, {}).active,
    true,
  );
  for (const row of [
    item,
    { ...item, discontinued: true },
    { overrides: { unpublish: true } },
    { publicationHold: true },
    { publicationHold: true, publicationState: "excluded" },
  ])
    assert.equal(
      decide(row, { isActive: false }, approved, { mode: "publish" }).active,
      false,
    );
  assert.equal(
    decide(interrupted, { partnerArchived: true }, approved, {
      mode: "publish",
    }).active,
    false,
  );
  assert.equal(
    decide({}, {}, { autoPublish: false }, { mode: "sync" }).active,
    false,
  );
  assert.equal(
    decide({}, {}, { autoPublish: false }, { mode: "publish" }).active,
    true,
  );
});
test("future approval applies only to recoverable holds and never other active or deliberately excluded records", () => {
  const rows = [
    { key: "a", listingId: 1, issues: [] },
    { listingId: 2, issues: ["MRP"] },
    { listingId: 3, published: true },
    { listingId: 4, protected: true },
    { listingId: 5, issues: [] },
    { listingId: 6, publicationState: "excluded", issues: ["MRP"] },
  ];
  assert.deepEqual(selection(rows, new Set(["a"]), true), {
    approved: [1],
    waiting: [2],
    held: [],
    excluded: [5, 6],
  });
  assert.deepEqual(selection(rows, new Set(["a"]), false), {
    approved: [1],
    waiting: [],
    held: [2],
    excluded: [5, 6],
  });
});
test("optional verified price ceiling requires complete expenses and positive or break-even approved margin", () => {
  const s = { currency: "INR", priceMode: "smart99" };
  const v = { sourcePrice: "500.01", mrp: "599", supplierCost: 480 };
  const opts = { expenses: { gatewayCharges: 10, shipping: 30, tax: 5 } };
  assert.throws(() => offerQuote({}, v, s, opts), /exceeds/);
  assert.throws(
    () => offerQuote({}, v, { ...s, ceilingProfit: 25 }),
    /minimum profit/,
  );
  const q = offerQuote({}, v, { ...s, ceilingProfit: 74 }, opts);
  assert.equal(q.sellingPaise, 59900);
  assert.equal(q.profitPaise, 7400);
  assert.equal(q.ceilingApplied, true);
  assert.throws(
    () => offerQuote({}, v, { ...s, ceilingProfit: 74.01 }, opts),
    /minimum profit/,
  );
  assert.throws(
    () =>
      offerQuote({}, v, { ...s, ceilingProfit: 1 }, { ...opts, price: 650 }),
    /exceeds/,
  );
  assert.throws(
    () => offerQuote({}, { ...v, mrp: 410 }, { ...s, ceilingProfit: 0 }, opts),
    /ceiling/,
  );
  assert.equal(offerQuote({}, { ...v, mrp: 999 }, s, opts).sellingPaise, 69900);
});
test("manual matches are suggestions and cannot change the records", () => {
  const products = [
    { _id: 1, name: "Cross-fit Shirt" },
    { _id: 2, name: "CrossFit shirt" },
    { _id: 3, name: "Other tumbler" },
  ];
  const notes = reviewMatches([], products);
  assert.match(notes[1].reason, /Same name/);
  assert.match(notes[2].reason, /Manual listing/);
  assert.deepEqual(products[2], { _id: 3, name: "Other tumbler" });
});
