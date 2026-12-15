"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ids, team, hold, catalogue, leads, transition } = require("../utils/operations/departments");
const { signals, overdue, mrpObservation, completeMissingPage } = require("../utils/operations/dispatch");
const { extract } = require("../utils/partner/pageMrp");
const { measure, changes } = require("../utils/partner/coverage");
const now = new Date("2026-10-04T00:00:00Z");

test("all 20 leads receive real incident categories with a backup and specialists", () => {
  const groups = Object.fromEntries(Object.keys(leads).map(code => [code, [true]]));
  groups.workers = ["finance", "pricing", "inventory", "fulfilment"];
  const duties = Object.fromEntries(Object.keys(leads).map(code => [code, [code, "Check", "health"]]));
  const routed = [...signals(groups, duties, now).values()];
  const check = [...signals({ quality: [true], checkoutDefects: 1, qualityCheckedAt: now }, duties, now).values()];
  const assigned = new Set([...routed, ...check].map(r => r.role));
  assigned.add(catalogue[hold({ publicationState: "approval" })][0]);
  assigned.add(catalogue[hold({ mrpMissing: true })][0]);
  assert.equal(ids.length, 20);
  assert.deepEqual(assigned, new Set(ids));
  for (const id of ids) {
    const { lead, backup, specialists } = team(id);
    assert.notEqual(lead, backup);
    assert.ok(specialists.length >= 2);
  }
  assert.ok(routed.find(r => r._id === "workers:finance"));
  assert.equal(check[0].role, "checkout");
  assert.equal(transition(null, check[0], now).dueAt - now, 900000);
});

test("activation only counts completed official checks for the current case", () => {
  assert.equal(catalogue.mrp[0], "activation");
  assert.equal(team("activation").backup, team("pricing").lead);
  for (const outcome of [undefined, "queued", "unrecorded", "failed"])
    assert.equal(mrpObservation({ outcome, checkedAt: +now }, now), null);
  for (const outcome of ["missing", "conflict", "evidence"]) {
    const page = { outcome, checkedAt: +now };
    assert.deepEqual(mrpObservation(page, now), now);
    assert.equal(mrpObservation({ ...page, attemptedAt: +now + 1 }, now), null);
    assert.equal(mrpObservation(page, new Date(+now - 1)), null);
  }
});

test("one exact negative pass routes to evidence without claiming verification or two checks", () => {
  const brand = { origin: "https://example.test", currency: "INR", platform: "shopify", mrpRequired: true };
  const raw = { id: 123, url: brand.origin + "/products/leggings",
    inventoryUrl: "/products/leggings.json", currency: "INR", description: "Activewear",
    variants: [{ id: 11, sku: "L1", size: "M", color: "Grey", sourcePrice: 699 },
      { id: 12, sku: "L2", size: "S", color: "Grey", sourcePrice: 699 }] };
  const page = { ...extract("", raw, +now), matches: ["11", "12"] };
  const row = { publicationState: "blocked", mrpMissing: true,
    applied: { coverage: { evidence: [] } }, source: { ...raw, pageMrp: page } };
  assert.equal(completeMissingPage(row, brand, now), true);
  const signal = { role: "activation", code: "mrp", signature: "group", observedAt: now, completeMissing: true };
  let task = transition(null, signal, now);
  assert.equal(task.state, "evidence");
  assert.equal(task.owner, team("activation").lead);
  assert.equal(task.verifiedAt, null);
  assert.ok(!Object.hasOwn(task, "completeMissing"));
  task = transition(task, signal, new Date(+now + 3000));
  assert.equal(task.checks, 1);
  assert.equal(transition(task, { ...signal, observedAt: null }, now).state, "working");
  for (const patch of [
    { outcome: "failed" }, { outcome: "conflict" }, { outcome: "evidence" },
    { attemptedAt: +now + 1 }, { attemptedAt: "invalid" }, { retryAfter: +now + 1 },
    { expires: +now }, { expires: +now + 86400001 }, { key: "wrong" },
    { manufacturerChecked: false }, { disclosureKey: "" },
    { matches: ["11"] }, { matches: ["12", "12"] }, { conflicts: ["12"] },
    { values: [["11", 899]] }, { values: null },
  ]) assert.equal(completeMissingPage({ ...row, source: { ...raw, pageMrp: { ...page, ...patch } } },
    brand, now), false, JSON.stringify(patch));
  for (const patch of [
    { verificationError: "timeout" }, { applied: { coverage: { evidence: ["matched"] } } },
    { publicationState: "published" }, { source: { ...row.source, description: "Updated" } },
    { source: { ...row.source, variants: [raw.variants[0], { ...raw.variants[1], sourcePrice: 799 }] } },
    { source: { ...row.source, variants: [raw.variants[0], null] } },
  ]) assert.equal(completeMissingPage({ ...row, ...patch }, brand, now), false);
  assert.equal(completeMissingPage(row, { ...brand, pendingSync: true }, now), false);
  assert.equal(completeMissingPage(row, { ...brand, paused: true }, now), false);
});

test("cause routing honours manual exclusion, owner approval and conflicting evidence", () => {
  const row = { mrpMissing: true, publicationState: "blocked", problem: "A verified MRP is missing." };
  assert.equal(hold(row), "mrp");
  assert.equal(hold({ ...row, overrides: { unpublish: true } }), undefined);
  assert.equal(hold({ ...row, publicationState: "approval" }), "approval");
  assert.equal(hold({ ...row, problem: "Official variant prices disagree." }), "conflict");
  assert.equal(hold({ ...row, problem: "Delivery is unavailable for this product." }), "dispatch");
  assert.equal(hold({ ...row, verificationError: "fetch failed" }), "source");
  assert.equal(hold({ ...row, problem: "Product photograph missing" }), "photo");
  assert.equal(hold({ ...row, problem: "Unrecognised category" }), "identity");
  assert.equal(hold({ ...row, problem: "Stock verification pending." }), "stock");
});

test("failed or cached checks never advance evidence and a new scope restarts counting", () => {
  const signal = { role: "pricing", code: "mrp", signature: "abc", observedAt: now };
  let task = transition(null, signal, now);
  const later = new Date(+now + 300000);
  task = transition(task, { ...signal, observedAt: null }, later);
  task = transition(task, signal, later);
  assert.equal(task.checks, 1);
  task = transition(task, { ...signal, observedAt: later }, later);
  assert.equal(task.state, "evidence");
  task = transition(task, { ...signal, signature: "xyz", observedAt: later }, later);
  assert.equal(task.checks, 1);
  assert.equal(task.state, "working");
  const delayed = { interval: 5, syncPrice: true, lastPriceSync: new Date(+now - 10 * 60000) };
  assert.ok(overdue(delayed, now));
  assert.equal(overdue({ ...delayed, paused: true }, now), false);
});

test("option changes are identity-aware, no baseline gains or duplicate activations", () => {
  const variants = ["S", "M"].map((size, id) => ({ id: id + 1, size, color: "Grey" }));
  const make = size => {
    const prices = variants.map(v => ({ ...v, mrpUnitAmount: v.size === size ? 115000 : null }));
    return measure({ variants }, prices, {
      isActive: true, price: 899, stock: 0, variantPrices: prices.filter(v => v.size === size),
      availabilityOptions: variants.map(v => ({ ...v, available: true, remaining: 1 })),
    });
  };
  const before = make("S"), after = make("M");
  assert.equal(changes(null, before), undefined);
  assert.equal(changes(after, after), undefined);
  assert.deepEqual(changes(before, after), { evidenceGained: 1, evidenceLost: 1, optionsEnabled: 1, optionsDisabled: 1 });
  assert.deepEqual(measure({ variants: [] }, [], {}), undefined);
});

test("founder report separates changes to MRP from changes to purchasability", () => {
  const { digest } = require("../utils/operations/founderNotes");
  const brief = counts => digest({ h:21, key:"2026-01-01", extra:[] },
    {counts, finance:{}}, [], 0, null).body;
  const changes = { evidenceGained:6, evidenceLost:1, optionsEnabled:2, optionsDisabled:3 };
  assert.match(brief(changes), /MRP evidence gained 6, lost 1.*options enabled 2, disabled 3/);
  assert.doesNotMatch(brief({}), /Variant changes/);
  assert.doesNotMatch(brief({...changes,evidenceLost:null}), /Variant changes/);
});
