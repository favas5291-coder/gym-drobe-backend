"use strict";

const { startOf, day, dateKey, paise } = require("./ledger");
const { ids, team } = require("./departments");
const operations = "/admin/operations";
const hour = 3600000;

// Use IST throughout, including UTC dates which roll over at 05:30 local time.
function slots(now, watermark) {
  const today = startOf("today", now);
  const earliest = Math.max(watermark ? +watermark : +now - day, +now - 7 * day);
  const due = [];
  for (let d = +startOf("today", earliest); d <= +today; d += day) {
    for (const h of [8, 14, 21]) {
      const at = new Date(d + h * hour);
      if (+at > +now || +at <= earliest) continue;
      const key = dateKey(at);
      const extra = [];
      if (h === 21 && new Date(key).getUTCDay() === 0)
        extra.push({ label: "Week to 9 pm Sunday", since: startOf("week", at), until: at });
      if (h === 8 && key.endsWith("-01"))
        extra.push({ label: "Previous month", since: startOf("month", d - day), until: new Date(d) });
      due.push({ h, key, at, since: new Date(d), extra });
    }
  }
  return watermark ? due : due.slice(-1);
}

const money = n => Number.isSafeInteger(n)
  ? "₹" + (n / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 }) : "pending";
function financial(label, { counts: c, finance: f }) {
  return [
    label + " · " + c.orders + " orders, " + c.paid + " paid, " + c.shipped + " in transit, " +
      c.delivered + " delivered, " + c.cancelled + " cancelled.",
    "Recorded receipts " + money(f.received) + ", refunds " + money(f.refunds) +
      ", COD due " + money(f.codDue) + ".",
    "Estimated contribution " + money(f.estimatedContribution) +
      ". Confirmed contribution " + money(f.reconciledContribution) + " across " +
      c.reconciledOrders + " reconciled orders.",
    c.unresolvedCosts + " with costs to check. " + c.attention + " orders need review.",
  ].join(" ");
}

function digest(slot, main, supplemental, open, catalogue) {
  const parts = [financial("Orders placed today", main)];
  if (Number.isInteger(main.counts.imported))
    parts.push("Imported " + main.counts.imported + " listings.");
  if (Number.isInteger(catalogue?.restricted))
    parts.push("Latest catalogue check · " + catalogue.restricted + " restricted, " +
      catalogue.missingMRP + " missing MRP, " + catalogue.soldOut + " sold out.");
  if (Number.isInteger(catalogue?.withStock) && Number.isInteger(catalogue.unknown))
    parts.push("Of the paused listings, " + catalogue.withStock + " have reported stock and " +
      catalogue.unknown + " have unconfirmed stock.");
  if (Number.isInteger(catalogue?.recovered24h) && Number.isInteger(catalogue.paused24h))
    parts.push("Last 24 hours · " + catalogue.recovered24h + " listings returned to sale, " +
      catalogue.paused24h + " paused. Check individual cases for checkout verification.");
  const { evidenceGained, evidenceLost, optionsEnabled, optionsDisabled } = main.counts;
  if ([evidenceGained, evidenceLost, optionsEnabled, optionsDisabled]
    .every(n => Number.isSafeInteger(n) && n >= 0))
    parts.push("Variant changes today · MRP evidence gained " + evidenceGained +
      ", lost " + evidenceLost + ". Purchase options enabled " + optionsEnabled +
      ", disabled " + optionsDisabled + ". Counts include repeat changes.");
  if (main.counts.requests > 0) parts.push(
    "Catalogue API · " + main.counts.requests + " requests, " + main.counts.slowResponses +
      " slow, " + main.counts.serverErrors + " server errors.");
  for (const [i, row] of supplemental.entries())
    parts.push(financial(slot.extra[i].label, row));
  parts.push("At review time " + open + " department cases remain open.");
  return {
    key: ["report", slot.key, slot.h], at: slot.at, path: operations, severity: "info",
    title: ({ 8: "Morning briefing", 14: "Afternoon update", 21: "Evening briefing" })[slot.h] +
      (slot.extra.length ? " · " + slot.extra[0].label : ""),
    body: parts.join("\n"),
  };
}

const orderStates = {
  "payment-pending": "Payment pending", confirmed: "Order confirmed", processing: "Order processing",
  shipped: "Order shipped", "out-for-delivery": "Out for delivery", delivered: "Order delivered",
  cancelled: "Order cancelled",
};
const paymentStates = ["pending", "partially-paid", "paid", "failed", "refunded", "partially-refunded"];
function orderNote(row) {
  if (row.metadata?.demo !== false || !Object.hasOwn(orderStates, row.status)) return null;
  const payment = paymentStates.includes(row.payment?.status) ? row.payment.status : "unconfirmed";
  const refund = ["pending", "manual-required", "refunded"].includes(row.refund?.status)
    ? row.refund.status : null;
  const returns = ["requested", "approved", "rejected", "completed"].includes(row.returnRequest?.status)
    ? row.returnRequest.status : null;
  const method = ({ cod: "COD", "cod-partial": "COD with advance", razorpay: "Razorpay" })[
    ["cod", "cod-partial", "razorpay"].includes(row.payment?.method) ? row.payment.method : ""
  ];
  const amount = row.pricing?.currency === "INR" ? paise(row.pricing.finalTotal) : null;
  const urgent = payment === "failed" || refund === "manual-required";
  const review = refund === "pending" || returns === "requested" || row.status === "cancelled";
  // Explicit allowlists keep names, addresses, tracking codes and gateway references out of messages.
  const suffix = String(row._id).slice(-8);
  const details = [(method || "Payment") + " · " + payment + "."];
  if (amount !== null) details.push("Order total " + money(amount) + ".");
  if (refund) details.push("Refund " + refund + ".");
  if (returns) details.push("Return " + returns + ".");
  details.push("Review order ending " + suffix + " in admin.");
  return {
    key: ["order", String(row._id), row.status, payment, method, amount, refund, returns],
    at: row.updatedAt, title: orderStates[row.status], body: details.join(" "), path: "/admin",
    severity: urgent ? "urgent" : review ? "review" : "info",
  };
}

function caseNote(event, task = {}) {
  const role = ids.includes(event.role) ? team(event.role).department : "Operations";
  const resolved = event.verified === true && event.state === "resolved";
  const urgent = !resolved && (event.escalated || ["security", "payments", "quality"].includes(event.role));
  const progress = resolved ? "Recovery verified" : event.reopened ? "Case reopened" :
    event.escalated ? "Escalated" : event.opened ? "New case" : "Status changed";
  const action = resolved ? "Independent verification completed." :
    event.state === "verifying" ? "Independent verification pending." :
    task.action || "Review the department case.";
  const activation = event.role === "activation" && task.code === "mrp";
  const brand = activation && typeof task.brand === "string" &&
    /^[\p{L}\p{M}0-9_.&' ()+-]{1,100}$/u.test(task.brand) ? task.brand : null;
  const step = activation && event.state === "evidence"
    ? "Check the missing variants against one official brand price list. A page scan cannot establish an absent MRP."
    : action;
  const detail = [brand, task.reason, step, event.owner, "Affected " + event.impact].filter(Boolean);
  return {
    key: ["case", String(event._id)], at: event.at, title: role + " · " + progress,
    body: detail.join(" · "), severity: resolved ? "recovered" : urgent ? "urgent" : "review",
    path: operations,
    // Critical emails for these source groups already have an independent sender.
    existingAlert: task.code === "vitals" || (!resolved && ["urgent", "review", "uncertain", "integrations", "workers",
      "support", "payments"].includes(task.code)),
  };
}

function destination(env) {
  const stage = (env.GYMDROBE_ENV || "").trim().toLowerCase();
  if (stage && stage !== "production") return null;
  if (env.NODE_ENV === "test" || (stage !== "production" &&
      !((env.NODE_ENV === "production" || env.RENDER === "true") &&
        /^https:\/\/(www\.)?gymdrobe\.com\/?$/i.test(env.FRONTEND_URL || "")))) return null;
  const address = env.GYMDROBE_OPERATIONS_ALERT_EMAIL;
  return typeof address === "string" && address.length <= 150 &&
    /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(address) &&
    ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN", "EMAIL_FROM"]
      .every(name => env[name]?.trim()) ? address.toLowerCase() : null;
}

function eligible(note, prefs, now) {
  return !!prefs?.emailEnabled && !!prefs.grant && !!prefs.since &&
    note.at >= prefs.since && now - note.at < day && !note.existingAlert &&
    (!prefs.urgentOnly || note.severity === "urgent");
}

module.exports = { slots, digest, orderNote, caseNote, destination, eligible };
