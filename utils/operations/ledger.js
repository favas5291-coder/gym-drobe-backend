"use strict";

const day = 86400000,
  ist = 19800000;

function startOf(period, now) {
  const d = new Date(Number(now) + ist);
  d.setUTCHours(0, 0, 0, 0);
  if (period === "week")
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (period === "month") d.setUTCDate(1);
  if (period === "year") d.setUTCMonth(0, 1);
  return new Date(Number(d) - ist);
}

function dateKey(d) {
  return new Date(Number(d) + ist).toISOString().slice(0, 10);
}

const integer = (n) => Number.isSafeInteger(n) && n >= 0;
function paise(value) {
  const result = Math.round(value * 100);
  return typeof value === "number" &&
    value >= 0 &&
    integer(result) &&
    Math.abs(value * 100 - result) < 0.0001
    ? result
    : null;
}
function total(values) {
  let sum = 0;
  for (const n of values) {
    if (!Number.isSafeInteger(n) || !Number.isSafeInteger(sum + n)) return null;
    sum += n;
  }
  return sum;
}

function reconcile(
  order,
  lines,
  receipt = null,
  automatic = [],
  settlements = [],
  awaitingConfirmation = false,
) {
  const p = order.payment || {},
    issues = [];
  const items = order.items || [];
  const cancelled =
    order.status === "cancelled" || order.cancellation?.status === "cancelled";
  const returned = ["requested", "approved", "completed"].includes(
    order.returnRequest?.status,
  );
  const refundOpen =
    ["pending", "manual-required"].includes(order.refund?.status) ||
    ["submitting", "uncertain"].includes(order.refund?.submissionState);
  const delivered = order.status === "delivered" && !cancelled;
  const failed = order.status === "payment-pending" || p.status === "failed";
  const billed =
    order.pricing?.currency === "INR" ? paise(order.pricing.finalTotal) : null;
  const customerShipping = paise(order.pricing?.shipping);
  const gross = paise(p.grossCollected),
    paid = paise(p.amountPaid);
  const refunded = paise(p.refundedAmount),
    due = paise(p.amountDue);
  const cod = ["cod", "cod-partial"].includes(p.method);
  const closedRefund = order.refund?.status === "refunded";
  const reconciled =
    p.amountsReconciled === true &&
    [billed, gross, paid, refunded, due].every(integer) &&
    gross === paid + refunded &&
    gross <= billed &&
    gross + due <= billed &&
    (!closedRefund ||
      (paise(order.refund.amount) != null &&
        paise(order.refund.amount) <= refunded));
  if (!reconciled) issues.push("Reconcile customer payment");
  if (refundOpen || returned) issues.push("Review returns or refund");
  if (awaitingConfirmation) issues.push("Verify supplier order before retrying");
  if (cancelled && paid > 0)
    issues.push("Check retained payment after cancellation");
  if (delivered && due > 0) issues.push("Collect outstanding balance");
  if (lines.some((l) => l.urgent)) issues.push("Check fulfilment alerts");

  const byIndex = new Map(lines.map((l) => [l.index, l]));
  const sourced = items.map((_, i) => byIndex.get(i));
  const complete =
    items.length > 0 &&
    byIndex.size === lines.length &&
    lines.length === items.length &&
    sourced.every(Boolean);
  const purchased = complete && sourced.every((l) => l.purchasedAt);
  const lineTotal = (key) =>
    complete && sourced.every((l) => integer(l[key]))
      ? total(sourced.map((l) => l[key]))
      : null;
  const purchases =
    purchased && sourced.every((l) => l.purchasePaise > 0)
      ? lineTotal("purchasePaise")
      : null;
  const shipping = lineTotal("shippingPaise");
  // The manual form already groups processor charges, tax and incidentals.
  // Never subtract them twice or infer missing expenses from gross markup.
  const expenses = receipt
    ? total([
        receipt.gatewayPaise,
        receipt.taxPaise,
        receipt.returnShippingPaise,
        receipt.otherPaise,
      ])
    : lineTotal("expensesPaise");
  const byLine = new Map(automatic.map((a) => [String(a.line), a]));
  const confirmedAutomatic = (l) => {
    const a = byLine.get(String(l._id));
    return a &&
      a.purchasePaise === l.purchasePaise &&
      a.shippingPaise === l.shippingPaise &&
      a.supplierOrderNumber === l.supplierOrderNumber
      ? a
      : null;
  };
  const automaticPurchase = purchased && sourced.every(confirmedAutomatic);
  // Policy overhead supports a forecast only. The actual expense field
  // remains blank until the merchant books measured fees.
  const estimatedExpenses =
    expenses ??
    (complete
      ? total(
          sourced.map((l) => {
            const fee = l.expensesPaise ?? confirmedAutomatic(l)?.expensesPaise;
            return integer(fee) ? fee : null;
          }),
        )
      : null);
  const cost = complete
    ? total(
        sourced.map((l, i) => {
          const q = items[i].quantity,
            unit = items[i].sourcing?.sourceUnitPaise;
          if (l.purchasedAt)
            return l.purchasePaise > 0 ? l.purchasePaise : null;
          return integer(q) && q > 0 && integer(unit) && unit > 0
            ? q * unit
            : null;
        }),
      )
    : null;
  const sales = failed || cancelled ? 0 : billed;
  const costsKnown = [cost, shipping, expenses].every(integer);
  const unresolvedCosts =
    !costsKnown &&
    ((!failed && !cancelled) || lines.some((l) => l.purchasedAt));
  if (unresolvedCosts) issues.push("Confirm supplier costs, shipping and fees");
  const settled =
    reconciled &&
    !failed &&
    !cancelled &&
    !refundOpen &&
    !returned &&
    billed > 0 &&
    gross + due === billed &&
    ["paid", "partially-paid"].includes(p.status) &&
    refunded === 0 &&
    (p.status !== "paid" || due === 0);
  if (!receipt && (refunded > 0 || closedRefund))
    issues.push("Reconcile supplier reimbursement");
  if (
    reconciled &&
    !failed &&
    !cancelled &&
    !returned &&
    !refundOpen &&
    (gross + due !== billed || (p.status === "paid" && due !== 0))
  )
    issues.push("Check order total against collections");
  const estimatedContribution =
    settled && [cost, shipping, estimatedExpenses].every(integer)
      ? total([sales, -cost, -shipping, -estimatedExpenses])
      : null;
  const closedReturn =
    !!receipt &&
    reconciled &&
    !refundOpen &&
    refunded > 0 &&
    ["refunded", "partially-refunded"].includes(p.status) &&
    !["requested", "approved"].includes(order.returnRequest?.status) &&
    (delivered || (cancelled && paid === 0)) &&
    sales != null;
  const realizedContribution =
    !awaitingConfirmation &&
    purchased &&
    purchases != null &&
    costsKnown &&
    due === 0 &&
    !lines.some((l) => l.urgent)
      ? closedReturn
        ? total([
            paid,
            receipt.reimbursementPaise,
            -purchases,
            -shipping,
            -expenses,
          ])
        : delivered && p.status === "paid"
          ? estimatedContribution
          : null
      : null;
  if ((realizedContribution ?? estimatedContribution) < 0)
    issues.push("Negative contribution");

  // Estimate only the items waiting for a supplier purchase. An unknown
  // purchase state, a missing quantity or an unconfirmed source price must
  // not become a zero-cost supplier commitment.
  const fullyPaid = settled && p.status === "paid";
  const estimatedOutstandingCosts = awaitingConfirmation
    ? null
    : failed || cancelled || purchased || returned || refundOpen || refunded > 0
      ? 0
      : !complete || !fullyPaid
        ? null
        : total(sourced.map((line, index) => {
            if (line.purchasedAt) return 0;
            const { quantity, sourcing } = items[index];
            const unit = sourcing?.sourceUnitPaise;
            return line.status === "Awaiting purchase" &&
              integer(quantity) && quantity > 0 && integer(unit) && unit > 0
              ? unit * quantity
              : null;
          }));

  return {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    createdAt: order.createdAt,
    status: order.status,
    paymentStatus: p.status,
    sales,
    received: reconciled ? gross : null,
    refunds: reconciled ? refunded : null,
    retained: reconciled ? paid : null,
    balancesDue: reconciled ? due : null,
    codDue: !cod ? 0 : reconciled ? due : null,
    codAdvances:
      p.method !== "cod-partial"
        ? 0
        : reconciled && p.advancePaidAt && paise(p.advanceAmount) <= gross
          ? paise(p.advanceAmount)
          : null,
    purchases,
    shipping,
    expenses,
    automaticPurchase,
    manualPurchase: purchased && !automatic.length && !awaitingConfirmation,
    paymentMismatch: !reconciled,
    refundOpen,
    // Supplier settlement obligations and direct purchase costs are distinct.
    settlementPending: total(settlements.map((s) => s.pendingAmount)),
    settlementOutstanding: total(
      settlements.map((s) => {
        const amount = total([
          s.targetAmount,
          -s.paidAmount,
          -(s.withheldAmount ?? 0),
          s.recoverySettledAmount ?? 0,
        ]);
        return amount === null ? null : Math.max(0, amount);
      }),
    ),
    settlementPaid: total(settlements.map((s) => s.paidAmount)),
    gateway: receipt?.gatewayPaise ?? null,
    taxes: receipt?.taxPaise ?? null,
    returnShipping: receipt?.returnShippingPaise ?? null,
    reimbursed: receipt?.reimbursementPaise ?? null,
    canConfirmExpenses: !awaitingConfirmation && purchases != null && shipping != null && reconciled,
    confirmedExpenses: receipt
      ? {
          reference: receipt.reference,
          at: receipt.at,
          gatewayPaise: receipt.gatewayPaise,
          taxPaise: receipt.taxPaise,
          returnShippingPaise: receipt.returnShippingPaise,
          otherPaise: receipt.otherPaise,
          reimbursementPaise: receipt.reimbursementPaise,
        }
      : null,
    grossMarkup:
      !cancelled &&
      !failed &&
      purchases != null &&
      customerShipping != null &&
      billed != null
        ? total([billed, -customerShipping, -purchases])
        : null,
    estimatedContribution,
    realizedContribution,
    paid: fullyPaid,
    awaitingConfirmation,
    shipped: !cancelled && ["shipped", "out-for-delivery"].includes(order.status),
    estimatedOutstandingCosts,
    delivered,
    purchased,
    cancelled,
    returned,
    unresolvedCosts,
    reasons: issues,
  };
}

const fields = [
  "settlementPending",
  "settlementOutstanding",
  "settlementPaid",
  "sales",
  "received",
  "purchases",
  "refunds",
  "shipping",
  "expenses",
  "gateway",
  "taxes",
  "returnShipping",
  "reimbursed",
  "grossMarkup",
  "retained",
  "codDue",
  "codAdvances",
  "balancesDue",
  "estimatedOutstandingCosts",
  "estimatedContribution",
  "realizedContribution",
];
function summary() {
  return {
    counts: {
      reconciledOrders: 0,
      automaticPurchase: 0,
      manualPurchase: 0,
      paymentMismatch: 0,
      refundOpen: 0,
      negativeContribution: 0,
      orders: 0,
      paid: 0,
      awaitingConfirmation: 0,
      shipped: 0,
      purchased: 0,
      delivered: 0,
      cancelled: 0,
      returns: 0,
      attention: 0,
      unresolvedCosts: 0,
    },
    finance: {
      ...Object.fromEntries(fields.map((f) => [f, 0])),
      reconciledContribution: null,
    },
  };
}

function accumulate({ finance, counts }, entry) {
  counts.orders++;
  for (const name of [
    "automaticPurchase",
    "manualPurchase",
    "refundOpen",
    "paymentMismatch",
    "purchased",
    "paid",
    "awaitingConfirmation",
    "shipped",
    "delivered",
    "cancelled",
    "unresolvedCosts",
  ])
    if (entry[name]) counts[name]++;
  if ((entry.realizedContribution ?? entry.estimatedContribution) < 0)
    counts.negativeContribution++;
  if (entry.returned) counts.returns++;
  if (entry.reasons.length) counts.attention++;
  if (Number.isSafeInteger(entry.realizedContribution)) {
    const prior = counts.reconciledOrders ? finance.reconciledContribution : 0;
    finance.reconciledContribution = total([prior, entry.realizedContribution]);
    counts.reconciledOrders++;
  }
  // An incomplete cohort must never suggest a made-up total.
  for (const key of fields) finance[key] = total([finance[key], entry[key]]);
}
module.exports = {
  startOf,
  dateKey,
  day,
  paise,
  reconcile,
  summary,
  accumulate,
};
