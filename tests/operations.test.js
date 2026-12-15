"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  summary,
  accumulate,
  reconcile,
  paise,
  startOf,
  dateKey,
} = require("../utils/operations/ledger");
const { roles } = require("../utils/operations/health");

const base = {
  status: "delivered",
  payment: {
    status: "paid",
    method: "razorpay",
    amountsReconciled: true,
    grossCollected: 1799,
    amountPaid: 1799,
    amountDue: 0,
    refundedAmount: 0,
  },
  pricing: { finalTotal: 1799, currency: "INR", shipping: 0 },
  items: [{ quantity: 1, sourcing: { sourceUnitPaise: 169900 } }],
};
const line = {
  index: 0,
  purchasedAt: new Date(),
  shippingPaise: 4000,
  purchasePaise: 169900,
  expensesPaise: 3600,
};
const paid = (updates = {}) => ({
  ...base,
  payment: { ...base.payment, ...updates },
});
const receipt = {
  gatewayPaise: 3400,
  taxPaise: 200,
  returnShippingPaise: 0,
  otherPaise: 0,
  reimbursementPaise: 0,
};

test("realized contribution requires payment, supplier costs, confirmed expenses and delivery", () => {
  const actual = reconcile(base, [line]);
  assert.equal(actual.grossMarkup, 10000);
  assert.equal(actual.realizedContribution, 2400);
  assert.equal(
    reconcile({ ...base, status: "processing" }, [line]).realizedContribution,
    null,
  );
  const pending = reconcile(base, [
    { ...line, purchasedAt: null, purchasePaise: null },
  ]);
  assert.equal(pending.estimatedContribution, 2400);
  assert.equal(pending.realizedContribution, null);
  for (const value of [null, -100, 0.5, NaN, undefined]) {
    const entry = reconcile(base, [{ ...line, expensesPaise: value }]);
    assert.equal(entry.realizedContribution, null);
    assert.equal(entry.estimatedContribution, null);
    assert.equal(entry.unresolvedCosts, true);
  }
  const total = summary();
  accumulate(total, actual);
  accumulate(total, pending);
  assert.equal(total.finance.realizedContribution, null);
  assert.equal(total.finance.reconciledContribution, 2400);
  assert.equal(total.counts.reconciledOrders, 1);
  assert.equal(total.counts.purchased, 1);
  assert.equal(total.counts.manualPurchase, 1);
  assert.equal(total.counts.automaticPurchase, 0);
  assert.equal(total.counts.delivered, 2);
});

test("confirmed breakdown replaces the grouped expense exactly once and counts supplier reimbursement separately", () => {
  const entry = reconcile(base, [line], receipt);
  assert.equal(entry.realizedContribution, 2400);
  assert.equal(entry.expenses, 3600);
  const refunded = paid({
    status: "refunded",
    refundedAmount: 1799,
    amountPaid: 0,
  });
  assert.equal(reconcile(refunded, [line]).realizedContribution, null);
  assert.equal(
    reconcile(refunded, [line], { ...receipt, reimbursementPaise: 169900 })
      .realizedContribution,
    -7600,
  );
  const risk = summary();
  const loss = reconcile(refunded, [line], { ...receipt, reimbursementPaise: 169900 });
  accumulate(risk, loss);
  assert.equal(risk.counts.negativeContribution, 1);
  assert.ok(loss.reasons.includes("Negative contribution"));
  const pending = reconcile({ ...base, refund: { status: "pending" } }, [line]);
  accumulate(risk, pending);
  assert.equal(risk.counts.refundOpen, 1);
  assert.equal(pending.realizedContribution, null);
  assert.equal(reconcile({ ...base, status: "cancelled" }, [line]).sales, 0);
});

test("COD advances, inconsistent payments and missing item costs cannot become realized earnings", () => {
  const cod = paid({
    method: "cod-partial",
    advanceAmount: 99,
    advancePaidAt: new Date(),
    status: "partially-paid",
    grossCollected: 99,
    amountPaid: 99,
    amountDue: 1700,
  });
  const entry = reconcile(cod, [line]);
  assert.equal(entry.codAdvances, 9900);
  assert.equal(entry.received, 9900);
  assert.equal(entry.codDue, 170000);
  assert.equal(entry.realizedContribution, null);
  assert.equal(
    reconcile(paid({ grossCollected: 1700 }), [line]).received,
    null,
  );
  assert.equal(
    reconcile(paid({ amountsReconciled: false }), [line]).realizedContribution,
    null,
  );
  assert.equal(
    reconcile({ ...base, items: base.items.concat(base.items) }, [line])
      .purchases,
    null,
  );
  assert.equal(reconcile(base, [line, line]).realizedContribution, null);
  assert.equal(paise(19.99), 1999);
  assert.equal(paise(20.001), null);
  assert.equal(paise("10"), null);
});

test("health never infers active operations from settings alone", () => {
  const now = Date.now();
  const stale = {
    status: "No recent signal",
    heartbeat: new Date(now - 800000),
    brands: 1,
    delayed: 1,
  };
  const result = roles(
    {
      catalogue: { pricing: stale, inventory: stale },
      brands: 1,
      pending: 1,
      alerts: 0,
      enabled: 1,
      control: { lastCheck: new Date(now) },
      deliveryEnabled: true,
      cases: 0,
    },
    now,
  );
  assert.equal(result.length, 15);
  assert.ok(result.every(r => r.department && r.action && r.cadence));
  assert.equal(
    result.some((r) => r.status === "Active"),
    false,
  );
  assert.equal(result.find((r) => r.id === "purchasing").status, "Off");
  assert.equal(
    result.find((r) => r.id === "finance").status,
    "No recent signal",
  );
});

test("IST reporting rolls over at local midnight and weeks start on Monday", () => {
  const now = new Date("2026-12-13T18:30:00Z");
  assert.equal(dateKey(startOf("today", now)), "2026-12-14");
  assert.equal(dateKey(startOf("week", now)), "2026-12-14");
  assert.equal(dateKey(startOf("week", +now - 1)), "2026-12-07");
  assert.equal(startOf("month", now).toISOString(), "2026-11-30T18:30:00.000Z");
});

test("automated supplier quote expenses support an estimate only. Marketplace balances remain separate", () => {
  const purchased = {
    ...line,
    _id: "line",
    supplierOrderNumber: "supplier-reference",
    expensesPaise: undefined,
  };
  const attempts = [{ ...purchased, line: "line", expensesPaise: 3600 }];
  const entitlements = [
    {
      targetAmount: 50000,
      pendingAmount: 5000,
      paidAmount: 24000,
      withheldAmount: 500,
    },
  ];
  const result = reconcile(base, [purchased], null, attempts, entitlements);
  assert.equal(result.estimatedContribution, 2400);
  assert.equal(result.realizedContribution, null);
  assert.equal(result.expenses, null);
  assert.equal(result.automaticPurchase, true);
  assert.equal(result.settlementOutstanding, 25500);
  assert.equal(result.settlementPending, 5000);
  assert.equal(result.settlementPaid, 24000);
});
