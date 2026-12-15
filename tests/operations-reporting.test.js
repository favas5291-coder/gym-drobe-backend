"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { startOf, reconcile, accumulate, summary } = require("../utils/operations/ledger");
const { previousWindow, briefingWindow, leaders, priorities } = require("../utils/operations/insights");
const download = require("../utils/operations/export");

const item = {
  name: "Exercise mat",
  brand: "Gym Supply",
  product: "mat",
  quantity: 2,
  sourcing: { sourceUnitPaise: 59900 },
};
const order = {
  status: "processing",
  items: [item],
  payment: {
    status: "paid",
    method: "razorpay",
    amountsReconciled: true,
    grossCollected: 1398,
    amountPaid: 1398,
    amountDue: 0,
    refundedAmount: 0,
  },
  pricing: { currency: "INR", finalTotal: 1398, shipping: 0 },
};
const waiting = { index: 0, status: "Awaiting purchase" };
const cutoff = new Date("2026-12-14T15:30:00Z");

test("evening briefing always uses a 21:00 India cutoff and recovers the latest missed run", () => {
  const prior = briefingWindow(+cutoff - 1);
  assert.deepEqual(prior.next, cutoff);
  assert.equal(prior.until.toISOString(), "2026-12-13T15:30:00.000Z");
  const at = briefingWindow(cutoff);
  assert.equal(at.since.toISOString(), "2026-12-13T18:30:00.000Z");
  assert.deepEqual(at.until, cutoff);
  assert.deepEqual(briefingWindow(+cutoff + 18 * 3600000), at);
});

test("comparisons respect local boundaries and stop at a shorter previous period", () => {
  assert.equal(startOf("year", cutoff).toISOString(), "2025-12-31T18:30:00.000Z");
  for (const period of ["today", "week", "month", "year"]) {
    const prior = previousWindow(period, cutoff);
    assert.equal(+prior.until - prior.since, +cutoff - startOf(period, cutoff));
    assert.ok(prior.until <= startOf(period, cutoff));
  }
  const march = new Date("2024-03-31T00:00:00Z");
  const february = previousWindow("month", march);
  assert.equal(february.since.toISOString(), "2024-01-31T18:30:00.000Z");
  assert.equal(february.until.toISOString(), "2024-02-29T18:30:00.000Z");
});

test("pending item costs reflect confirmed orders and incomplete estimates stay unknown", () => {
  const first = reconcile(order, [waiting]);
  assert.equal(first.estimatedOutstandingCosts, 119800);
  assert.equal(first.paid, true);
  const uncertain = reconcile(order, [waiting], null, [], [], true);
  assert.equal(uncertain.awaitingConfirmation, true);
  assert.equal(uncertain.estimatedOutstandingCosts, null);
  assert.equal(first.shipped, false);
  const partial = reconcile({
    ...order,
    payment: { ...order.payment, amountPaid: 99, grossCollected: 99, amountDue: 1299,
      method: "cod-partial", status: "partially-paid" },
  }, [waiting]);
  assert.equal(partial.paid, false);
  assert.equal(partial.estimatedOutstandingCosts, null);
  const shipped = reconcile(
    { ...order, status: "out-for-delivery" },
    [{ ...waiting, purchasedAt: new Date(), purchasePaise: 119800 }],
  );
  assert.equal(shipped.shipped, true);
  assert.equal(shipped.estimatedOutstandingCosts, 0);
  const incomplete = reconcile({ ...order, items: [{ ...item, sourcing: {} }] }, [waiting]);
  assert.equal(incomplete.estimatedOutstandingCosts, null);
  assert.equal(reconcile({ ...order, status: "cancelled" }, [waiting]).paid, false);
  const totals = summary();
  for (const entry of [first, partial, shipped, incomplete]) accumulate(totals, entry);
  assert.equal(totals.finance.estimatedOutstandingCosts, null);
  assert.equal(totals.counts.paid, 3);
  assert.equal(totals.counts.shipped, 1);
  assert.ok(priorities(totals.counts).length);
});

test("sales rankings use only eligible quantities and avoid allocating a mixed order loss", () => {
  const rank = leaders();
  const other = { ...item, brand: "New brand", product: "second", quantity: 3 };
  rank.consume({ paid: true, realizedContribution: -500 }, [item, other]);
  assert.equal(rank.result().lossBrand, null);
  assert.equal(rank.result().lossProduct, null);
  rank.consume({ paid: false }, [{ ...other, quantity: 100 }]);
  rank.consume({ paid: true, estimatedContribution: -200 }, [{ ...item, brand: "gym supply" }]);
  rank.consume({ paid: false, realizedContribution: -100 }, [other]);
  assert.deepEqual(rank.result().topBrand, { name: item.brand, units: 4 });
  assert.deepEqual(rank.result().topProduct, { name: item.name, units: 4 });
  assert.deepEqual(rank.result().lossBrand, { name: other.brand, orders: 1 });
  rank.consume({ paid: true }, [{ ...other, product: null }]);
  assert.equal(rank.result().topProduct, null);
  rank.consume({ paid: true }, [{ ...item, quantity: 0 }]);
  assert.equal(rank.result().topBrand, null);
});

test("supplier loss counts use one identity for the whole purchase and remain private", () => {
  const rank = leaders();
  const supplier = "0123456789abcdef01234567";
  const a = { ...item, sourcing: { supplier } };
  const b = { ...a, sourcing: { supplier: "abcdef0123456789abcdef01" } };
  rank.consume({ realizedContribution: -499 }, [a, b]);
  assert.equal(rank.supplier(), null);
  rank.consume({ realizedContribution: -499 }, [a, a]);
  assert.deepEqual(rank.supplier(), { id: supplier, orders: 1 });
  assert.doesNotMatch(JSON.stringify(rank.result()), /0123456789abcdef/);
  rank.consume({ realizedContribution: -499 }, [a, item]);
  assert.equal(rank.supplier(), null);
});

test("downloads use a safe aggregate allowlist, integer paise, escaped cells and valid PDF offsets", () => {
  const report = {
    ...summary(),
    ...briefingWindow(cutoff),
    recordedAt: cutoff,
    priorities: ["Check orders."],
    topProduct: { name: "=Test <&> (T)", units: 4 },
    payment: "secret-payment",
    orderNumber: "private-order",
  };
  report.finance.received = 12345;
  report.finance.customer = "private-name";
  report.finance.shipping = null;
  const pdf = download.pdf(report).toString("latin1");
  const xlsx = download.xlsx(report).toString("utf8");
  for (const document of [pdf, xlsx]) {
    assert.match(document, /123\.45/);
    assert.match(document, /Unknown/);
    assert.match(document, /2026-12-14 21:00 IST/);
    assert.doesNotMatch(document, /secret-payment|private-name|private-order/);
    assert.match(document, /Check orders\./);
  }
  assert.match(xlsx, /^PK/);
  assert.match(xlsx, /&lt;&amp;&gt;/);
  assert.doesNotMatch(xlsx, /<f>/);
  assert.match(pdf, /^%PDF-1.4/);
  const at = Number(pdf.match(/startxref\n(\d+)/)[1]);
  assert.equal(pdf.slice(at, at + 4), "xref");
  for (const [i, match] of [...pdf.matchAll(/(\d{10}) 00000 n/g)].entries())
    assert.ok(pdf.slice(Number(match[1])).startsWith((i + 1) + " 0 obj"));
});
