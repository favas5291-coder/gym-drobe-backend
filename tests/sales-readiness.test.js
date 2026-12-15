"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { start, periods } = require("../utils/partner/salesReadiness");
const { resolve } = require("../utils/partner/mrp");
const { checkActivation } = require("../scripts/qa/live-checkout.cjs");
const source = {
  _id: "connection", mrpRequired: true, platform: "shopify",
  currency: "INR", autoPublish: true, releaseWhenReady: true,
  mrpDraft: { mode: "compare", check: "complete" },
};
const now = new Date("2026-12-15T00:00:00Z");
function listing(i, mode = "preview") {
  return {
    _id: i, inventory: { state: "partial" },
    source: { id: i, currency: "INR", variants: [
      { id: 2*i, sourcePrice: 699, compareAtPrice: 999 },
      { id: 2*i+1, sourcePrice: 699, compareAtPrice: 999 },
    ] },
    prepared: { raw: { mrp: 1199, pageMrp: { outcome: "evidence" } } },
    product: { partnerListing: i, isActive: mode === "active", catalogueOnly: mode === "preview",
      price: 799, stock: 0, availabilityOptions: [{ available: true, remaining: 1 }] },
  };
}
const empty = { aggregate: () => ({ option: async () => [] }) };

test("public previews, drafts, stock and saved variant evidence are independent", async () => {
  const state = start({ ...source, verifiedMrps: { v_4: 899 }, nextRun: new Date(+now + 60000) }, now);
  const pending = listing(1);
  pending.source.pageMrp = { outcome: "missing" };
  state.add(pending);
  state.add(listing(2, "active")); // One eligible selection.
  const sold = listing(3, "active");
  sold.source.mrp = 999;
  sold.product.availabilityOptions[0].remaining = 0;
  sold.product.stockStatus = "out-of-stock";
  state.add(sold);
  const result = await state.report(empty);
  assert.equal(result.visible, 3);
  assert.equal(result.shoppable, 1);
  assert.equal(result.shoppableVariants, null); // Missing live price projection.
  assert.equal(result.inStockRestricted, 1);
  assert.equal(result.paused, 1);
  assert.equal(result.soldOut, 1);
  assert.equal(result.totalVariants, 6);
  assert.equal(result.verifiedVariants, 3);
  assert.equal(result.missingVariants, 3);
  assert.equal(result.missingProducts, 2);
  assert.equal(result.autoRelease, true);
  assert.equal(result.pageOutcomes.missing, 1);
  assert.equal(result.pageOutcomes.unrecorded, 2);
  assert.equal(result.pageOutcomes.evidence, 0);
  assert.equal(result.nextCheck, "2026-12-15T00:01:00.000Z");
  assert.deepEqual(result.recovered, { today: 0, week: 0, month: 0 });
  assert.equal(pending.source.variants[0].mrp, undefined);
});
test("counts unique priced selections, excluding holds, used allowances and sold-out sizes", async () => {
  const state = start(source, now);
  for (const mode of ["active", "preview"]) {
    const row = listing(1, mode);
    Object.assign(row.product, {
      stock: 8, variants: {Red: {S: 4, M: 0}, Blue: {M: 2, L: 2}},
      availabilityOptions: [
        {color: "Blue", size: "S", available: true, remaining: 1},
        {color: "Blue", size: "M", available: true, remaining: 0},
      ],
      variantPrices: [["Red", "S"], ["Red", "M"], ["Blue", "S"], ["Blue", "M"], ["Red", "S"]]
        .map(([color, size]) => ({color, size, customerUnitAmount: 79900})),
    });
    state.add(row);
  }
  const result = await state.report(empty);
  assert.equal(result.shoppableVariants, 2);
  assert.equal(result.shoppable, 1);
});
test("unpublished, broken links and archived records cannot inflate visible or shoppable counts", async () => {
  const state = start({ ...source, awaitingPublication: true }, now);
  const manual = listing(2, "active");
  delete manual.product.partnerListing;
  manual.problem = "Private information";
  state.add(manual);
  const old = listing(3, "active");
  old.product.partnerArchived = true;
  state.add(old);
  state.add(listing(4, "hidden"));
  const result = await state.report({ aggregate() { throw Error("No history"); } });
  assert.equal(result.shoppable + result.visible, 0);
  assert.equal(result.recovered, null);
  assert.equal(result.autoRelease, false);
  assert.ok(!JSON.stringify(result).includes("Private information"));
});
test("recoveries count unique listings across Indian calendar boundaries and use the applied account", async () => {
  const when = new Date("2026-12-31T18:31:00Z");
  const startAt = periods(when);
  assert.equal(startAt.month.toISOString(), "2026-12-31T18:30:00.000Z");
  assert.equal(startAt.today.toISOString(), "2026-12-31T18:30:00.000Z");
  assert.equal(startAt.week.toISOString(), "2026-12-27T18:30:00.000Z");
  let pipeline;
  const result = await start(source, when).report({ aggregate(input) {
    pipeline = input;
    return { option: async () => [{ today: 0, week: 2, month: 0 }] };
  } });
  assert.equal(pipeline[0].$match.type, "purchase-recovered");
  assert.equal(pipeline[0].$match.connection, source._id);
  assert.deepEqual(pipeline[0].$match.createdAt, { $gte: startAt.week, $lte: when });
  assert.equal(pipeline[1].$group._id, "$listing");
  assert.equal(result.recovered.week, 2);
});
test("active report streams large and small catalogues without collecting product details", async () => {
  for (const count of [90, 100, 1000, 10000]) {
    const state = start(source, now);
    for (let i = 1; i <= count; i++) state.add(listing(i));
    const result = await state.report(empty);
    assert.equal(result.inStockRestricted, count);
    assert.equal(result.missingVariants, count * 2);
    assert.equal(result.shoppable, 0);
    assert.ok(JSON.stringify(result).length < 1300);
  }
});
test("a higher option declaration cannot lift an explicit product ceiling", () => {
  const raw = { mrp: 700, variants: [{ id: 22, mrp: 1000 }, { id: 23, mrp: 650 }] };
  assert.deepEqual(resolve(raw, source).variants.map(v => v.mrp), [700, 650]);
});

test("restricted sample quotes use the selected option and never submit payment", async () => {
  const data = [{ _id: "6b1e3a166d59792a103b2a54", brand: "Coitonic", catalogueOnly: true,
    previewStatus: { options: [{ color: "Black", size: "L", state: "available", retailPaise: 89900 }] } }];
  const logs = [];
  await checkActivation(data, async (url, options) => {
    assert.ok(url.endsWith("/api/payments/checkout/quote"));
    const { items } = JSON.parse(options.body);
    assert.deepEqual(items, [{ id: data[0]._id, selectedColor: "Black", selectedSize: "L", quantity: 1 }]);
    return { status: 409, json: async () => ({ success: false, code: "PRODUCT_UNAVAILABLE" }) };
  }, async () => {}, (_, line) => logs.push(JSON.parse(line)));
  assert.equal(logs[0].heldWithStock, 1);
  assert.equal(logs[0].candidates, 0);
  assert.equal(logs[1].ready, null);
  assert.equal(logs[2].ready, null);
  assert.equal(logs[3].ready, false);
  assert.equal(logs[3].submitted, false);
});
