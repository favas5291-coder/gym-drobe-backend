"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { ids, team, hold, catalogue, leads, transition } = require("../utils/operations/departments");
const { signals, overdue, mrpObservation } = require("../utils/operations/dispatch");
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
