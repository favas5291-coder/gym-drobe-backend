"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { identities, reconcileStock, transition } = require("../utils/partner/variantLedger");
const { normalized } = require("../utils/partner/product");
const { decide } = require("../utils/partner/publication");

const origin = "https://a-brand.example";
const source = {
  origin, currency: "INR", platform: "shopify", repairEnabled: true,
  supplier: "approved", statusSales: true, autoPublish: true, releaseWhenReady: true,
  priceMode: "smart99", cataloguePermission: { origin, supplier: "approved", approvedAt: new Date(), showPending: true },
};
const raw = {
  name: "Training Hoodie", category: "Hoodies", brand: "Brand", currency: "INR",
  url: origin + "/hoodie", images: [origin + "/photo.jpg"],
  variants: [
    { size: "S", color: "Red", sku: "RED-S", id: 1, sourcePrice: 500, availability: true },
    { size: "M", color: "Red", sku: "RED-M", id: 2, sourcePrice: 599, availability: true },
  ],
};
const fields = item => normalized(item, source).fields;

test("consumed allowances follow IDs through reordering and protect cancellation on relabelling", () => {
  const old = fields(raw);
  old.availabilityOptions[0].remaining = 0;
  const changed = { ...raw, variants: [raw.variants[1], { ...raw.variants[0], color: "Scarlet" }] };
  assert.throws(() => reconcileStock(fields(changed), { identities: identities(raw) }, old, {
    identities: identities(changed), statusSales: true,
  }), { code: "VARIANT_IDENTITY" });
  const fresh = { ...raw, variants: [...raw.variants].reverse() };
  const next = fields(fresh);
  reconcileStock(next, { identities: identities(raw) }, old, {
    identities: identities(fresh), statusSales: true,
  });
  assert.deepEqual(next.availabilityOptions.map(v => v.remaining), [1, 0]);
  assert.equal(next.stock, 0);
  assert.equal(next.variantPrices[1].customerUnitAmount, 59900);
});

test("numeric deductions remain on the same option and no stock is created when a feed changes format", () => {
  const counted = { ...raw, variants: raw.variants.map(v => ({ ...v, stock: 3 })) };
  const initial = fields(counted);
  const saved = { identities: identities(counted), variants: structuredClone(initial.variants) };
  initial.variants.Red.M = 2;
  const changed = { ...raw, variants: counted.variants.map(v => ({ ...v, color: "Scarlet" })) };
  const next = fields(changed);
  reconcileStock(next, saved, initial, { identities: identities(changed) });
  assert.equal(next.variants.Scarlet.M, 2);
  assert.equal(next.stock, 5);
  const status = fields(raw);
  reconcileStock(status, saved, initial, { identities: identities(raw) });
  assert.deepEqual(status.availabilityOptions.map(v => v.remaining), [1, 0]);
});

test("duplicate ids, conflicting labels and replacement SKUs cannot inherit approval", () => {
  const change = (index, edit) => ({ ...raw, variants: raw.variants.map((v, i) => i === index ? { ...v, ...edit } : v) });
  assert.throws(() => fields(change(1, { id: "1" })), { code: "VARIANT_IDENTITY" });
  assert.throws(() => fields(change(1, { id: {} })), { code: "VARIANT_IDENTITY" });
  for (const item of [change(0, { id: 77 }), change(0, { sku: "other" })]) {
    assert.throws(() => reconcileStock(fields(item), {}, fields(raw), {
      prior: raw, identities: identities(item), statusSales: true,
    }), { code: "VARIANT_IDENTITY" });
  }
});

test("undeliverable options never activate a purchase and an ordinary restock restores the allowed option", () => {
  const soldOut = fields({ ...raw, variants: raw.variants.map(v => ({ ...v, availability: false })) });
  const item = { ...raw, variants: [{ ...raw.variants[0], deliveryAvailable: false }, raw.variants[1]] };
  const restocked = fields(item);
  reconcileStock(restocked, {}, soldOut, { prior: raw, identities: identities(item), statusSales: true });
  assert.deepEqual(restocked.availabilityOptions.map(v => v.remaining), [0, 1]);
  assert.equal(fields({ ...raw, variants: raw.variants.map(v => ({ ...v, stock: 7, deliveryAvailable: false })) }).stock, 0);
  assert.equal(transition(false, { ...restocked, isActive: true }, true), "purchase-recovered");
  assert.equal(transition(true, { ...soldOut, isActive: true }, true), "purchase-paused");
  assert.equal(transition(true, { ...restocked, isActive: true }, true), undefined);
  assert.equal(transition(false, { ...restocked, isActive: true }, false), undefined);
  assert.equal(transition(false, { ...restocked, isActive: true, catalogueOnly: true }, true), undefined);
});

test("only an approved, previously live system preview may recover from a stale published marker", () => {
  const row = { publicationState: "published", applied: { everPublished: true } };
  const preview = { isActive: false, catalogueOnly: true, previewStatus: { pending: "stock" } };
  const can = (rowPatch, p, c, reason) =>
    decide({ ...row, ...rowPatch }, { ...preview, ...p }, { ...source, ...c }, { mode: "sync" }, reason).active;
  assert.ok(can());
  for (const c of [{ paused: true }, { awaitingPublication: true }, { supplier: "other" },
    { releaseWhenReady: false }, { autoPublish: false }, { cataloguePermission: undefined }])
    assert.equal(can({}, {}, c), false);
  for (const r of [{ publicationHold: true }, { publicationState: "protected" }, { discontinued: true },
    { publicationState: "excluded" }, { overrides: { unpublish: true } }])
    assert.equal(can(r), false);
  for (const p of [{ partnerArchived: true }, { catalogueOnly: false }, { previewStatus: null }])
    assert.equal(can({}, p), false);
  assert.equal(can({}, {}, {}, "A verified MRP is missing."), false);
});

test("zero count wins over a positive flag, missing delivery is unknown and changes are timestamped once", () => {
  const { availabilityOnly } = require("../utils/partner/inventory");
  const missing = availabilityOnly({ id: 1, availability: true, deliveryAvailable: false }, {}, new Date(1));
  assert.equal(missing.state, "unknown");
  assert.equal(missing.options[0].available, false);
  const sold = availabilityOnly({ id: 1, availability: true, stock: "0" }, missing, new Date(2));
  assert.equal(sold.state, "out");
  assert.equal(sold.options[0].available, false);
  const fresh = availabilityOnly({ id: 1, availability: true }, sold, new Date(3));
  const repeat = availabilityOnly({ id: 1, availability: true }, fresh, new Date(4));
  assert.equal(fresh.restock, true);
  assert.equal(repeat.restock, false);
  assert.equal(+repeat.changedAt, 3);
  assert.equal(+repeat.restockedAt, 3);
});

test("zero-only counts do not hide status-only siblings or grant units to sold-out sizes", () => {
  for (const sold of [
    { availability: "out_of_stock" }, { stock: 0, availability: true },
    { stock: "0", availability: false }, { stock: 0, availability: undefined },
  ]) {
    const item = { ...raw, variants: [{ ...raw.variants[0], ...sold }, raw.variants[1]] };
    const result = fields(item);
    assert.equal(result.stock, 0);
    assert.deepEqual(result.availabilityOptions.map(v => [v.available, v.remaining]), [[false, 0], [true, 1]]);
    const blocked = normalized(item, { ...source, statusSales: false }).fields;
    assert.deepEqual(blocked.availabilityOptions.map(v => v.remaining), [0, 0]);
    const old = fields(raw);
    old.availabilityOptions[1].remaining = 0;
    reconcileStock(result, {}, old, { prior: raw, identities: identities(item), statusSales: true });
    assert.equal(result.availabilityOptions[1].remaining, 0);
  }
  for (const stock of [1, "invalid", -1]) {
    const item = { ...raw, variants: [{ ...raw.variants[0], stock }, raw.variants[1]] };
    assert.throws(() => fields(item));
  }
});
test("a confirmed sold-out sibling with no count cannot block a counted available size", () => {
  const item = { ...raw, variants: [
    { ...raw.variants[0], stock: 2 },
    { ...raw.variants[1], availability: false },
  ] };
  const result = fields(item);
  assert.equal(result.stock, 2);
  assert.equal(result.variants.Red.S, 2);
  assert.equal(result.variants.Red.M, 0);
  assert.deepEqual(result.availabilityOptions, []);
  item.variants[1].availability = true;
  assert.throws(() => fields(item), /Mixed stock formats/);
  delete item.variants[1].availability;
  assert.throws(() => fields(item), /stock quantity unknown/);
});
