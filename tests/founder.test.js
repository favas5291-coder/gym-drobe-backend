"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { slots, digest, orderNote, caseNote, eligible, destination } = require("../utils/operations/founderNotes");
const { summary } = require("../utils/operations/ledger");
const { insert } = require("../utils/operations/founder");
const { deliver, save } = require("../utils/operations/founderDelivery");

const now = new Date("2026-11-01T15:30:00Z");
const prefs = { to: "owner@example.invalid", emailEnabled: true, urgentOnly: true,
  grant: "a", since: new Date("2026-10-01") };
const order = {
  _id: "1".repeat(24), updatedAt: now, metadata: { demo: false },
  customer: { address: "PRIVATE" }, status: "confirmed",
  payment: { status: "partially-paid", method: "cod-partial", razorpayOrderId: "PRIVATE" },
  pricing: { currency: "INR", finalTotal: 598 },
};

test("one digest per IST slot includes the monthly or weekly review without a duplicate evening send", () => {
  const due = slots(now, new Date("2026-10-31T15:30:00Z"));
  assert.deepEqual(due.map(d => d.h), [8, 14, 21]);
  assert.equal(due[0].extra[0].since.toISOString(), "2026-09-30T18:30:00.000Z");
  assert.equal(due[2].extra[0].since.toISOString(), "2026-10-25T18:30:00.000Z");
  assert.equal(slots(now, now).length, 0);
  assert.equal(slots(new Date(+now - 1))[0].h, 14);
  assert.deepEqual(slots(now), [due[2]]);
  const report = summary();
  report.finance.estimatedContribution = 3400;
  const note = digest(due[2], report, [summary()], 5);
  assert.match(note.body, /Estimated contribution ₹34/);
  assert.match(note.body, /Confirmed contribution pending/);
  assert.match(note.body, /Week to 9 pm Sunday/);
  assert.match(note.body, /5 department cases/);
});

test("private activation notes separate stock and evidence from recovery and omit unsafe inputs", () => {
  const slot = { key: "test", h: 8, at: now, extra: [] };
  const note = digest(slot, summary(), [], 1, { restricted: 3, missingMRP: 2, soldOut: 1,
    withStock: 1, unknown: 1, recovered24h: 0, paused24h: 3 });
  assert.match(note.body, /1 have reported stock/);
  assert.match(note.body, /0 listings returned to sale/);
  const event = { role: "activation", at: now, state: "evidence", impact: 2 };
  const issue = caseNote(event, { code: "mrp", brand: "Coitonic" });
  assert.match(issue.body, /Coitonic.*official brand price list/);
  assert.equal(issue.severity, "review");
  assert.doesNotMatch(caseNote(event, { code: "mrp", brand: "PRIVATE@invalid" }).body, /PRIVATE/);
});

test("order notes exclude demo orders, personal and payment identifiers, and repeated writes", () => {
  const original = orderNote(order);
  assert.equal(orderNote({ ...order, metadata: { demo: true } }), null);
  assert.equal(orderNote({ ...order, status: "PRIVATE" }), null);
  assert.doesNotMatch(JSON.stringify(original), /PRIVATE/);
  assert.match(original.body, /COD with advance/);
  assert.match(original.body, /₹598/);
  const operation = row => insert(orderNote(row), prefs, now).updateOne;
  assert.equal(operation(order).update.$setOnInsert.delivery, "inbox");
  assert.deepEqual(operation(order).filter, operation({ ...order, updatedAt: new Date() }).filter);
  const refund = { ...order, refund: { status: "manual-required" } };
  assert.notDeepEqual(operation(order).filter, operation(refund).filter);
  assert.equal(operation(refund).update.$setOnInsert.delivery, "queued");
});

test("only independently verified closures are recoveries, existing critical alerts stay single", () => {
  const event = { _id: "test", role: "pricing", at: now, impact: 3, state: "verifying", owner: "Pricing lead" };
  assert.equal(caseNote(event).severity, "review");
  assert.equal(caseNote({ ...event, state: "resolved" }).severity, "review");
  assert.equal(caseNote({ ...event, state: "resolved", verified: true }).severity, "recovered");
  const alert = caseNote({ ...event, role: "payments" }, { code: "payments" });
  assert.equal(alert.severity, "urgent");
  assert.equal(eligible(alert, prefs, now), false);
  const urgent = caseNote({ ...event, escalated: true });
  assert.equal(eligible(urgent, prefs, now), true);
  assert.equal(eligible(urgent, null, now), false);
  assert.equal(eligible(urgent, { ...prefs, since: new Date(+now + 1) }, now), false);
});

test("delivery is unavailable off production, and the request cannot nominate a recipient", async () => {
  const env = {
    NODE_ENV: "production", FRONTEND_URL: "https://www.gymdrobe.com",
    GYMDROBE_OPERATIONS_ALERT_EMAIL: prefs.to, GMAIL_CLIENT_ID: "fixture",
    GMAIL_CLIENT_SECRET: "fixture", GMAIL_REFRESH_TOKEN: "fixture", EMAIL_FROM: "fixture@example.invalid",
  };
  assert.equal(destination(env), prefs.to);
  assert.equal(destination({ ...env, GYMDROBE_ENV: "staging" }), null);
  assert.equal(destination({ ...env, NODE_ENV: "test" }), null);
  assert.equal(destination({ ...env, GYMDROBE_OPERATIONS_ALERT_EMAIL: "a@b.c\nBcc: x@y.zz" }), null);
  assert.equal(await save({}, { emailEnabled: true, urgentOnly: true, to: prefs.to }), 400);
  assert.equal(await save({ role: "customer" }, { emailEnabled: true, urgentOnly: true }), 403);
});

function outbox() {
  const row = { _id: "one", ...orderNote(order), delivery: "queued",
    severity: "urgent", grant: prefs.grant, attempts: 0 };
  const store = {
    find(filter) {
      return {
        sort() { return this; }, limit() { return this; },
        async lean() { return row.delivery === filter.delivery ? [{ ...row }] : []; },
      };
    },
    async updateMany(filter, update) {
      if (filter.delivery !== row.delivery) return;
      Object.assign(row, update.$set);
      row.attempts += update.$inc?.attempts || 0;
    },
    async bulkWrite(ops) { Object.assign(row, ops[0].updateOne.update.$set); },
  };
  return { row, store };
}

test("grant checked again after claim, revocation prevents a queued email", async () => {
  const { row, store } = outbox();
  await deliver(prefs, now, { store, check: async () => null, send: () => assert.fail("revoked") });
  assert.equal(row.delivery, "inbox");
});

test("repeated ticks and ambiguous send failures cannot duplicate a message", async () => {
  for (const timeout of [false, true]) {
    const { row, store } = outbox();
    let calls = 0;
    const run = () => deliver(prefs, now, {
      store, check: async () => prefs, send: async () => {
        calls++;
        assert.equal(row.delivery, "unconfirmed");
        if (timeout) throw Error("timeout");
      },
    });
    if (timeout) await assert.rejects(run, /confirmed/);
    else assert.equal(await run(), 1);
    assert.equal(await run(), 0);
    assert.equal(calls, 1);
    assert.equal(row.delivery, timeout ? "unconfirmed" : "sent");
  }
});

test("definitive provider rejection has a retry budget", async () => {
  const { row, store } = outbox();
  for (const expected of ["queued", "queued", "failed"]) {
    await assert.rejects(deliver(prefs, now, { store, check: async () => prefs,
      send: async () => { throw Object.assign(Error("rejected"), { definite: true }); },
    }), /confirmed/);
    assert.equal(row.delivery, expected);
  }
});
