"use strict";

const {
  getRazorpayMode,
  recordRazorpayAuth,
  checkoutPaymentAvailable,
  isRazorpayProduction,
  isRazorpayConfigured,
  hasRazorpayWebhookSecret,
} = require("../config/razorpay");

const minute = 60_000;
let lastWebhookAt = null;
let failedWebhookAt = 0;

// Called only after verifying the raw webhook signature. Per-process signals
// intentionally contain no order references, payment IDs or event payloads.
function recordWebhook(processed) {
  if (processed) lastWebhookAt = new Date().toISOString();
  else failedWebhookAt = Date.now();
}

// A single bounded page per resource. Never follow redirects with credentials.
// Keep only evidence of a state, not the provider's response (which includes PII).
async function sample(resource, authorization, request) {
  try {
    const response = await request(`https://api.razorpay.com/v1/${resource}?count=25`, {
      method: "GET",
      headers: { Authorization: authorization },
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status === 401 ? "rejected" : "unverified" };
    }
    const { items } = await response.json();
    if (!Array.isArray(items)) return { status: "unverified" };
    let latest = 0;
    let failures = 0;
    const now = Date.now();
    for (const item of items) {
      if (!Number.isSafeInteger(item?.created_at)) continue;
      const time = item.created_at * 1000;
      if (time <= 0 || time > now) continue;
      const observed = resource === "payments"
        ? item.status === "captured" && item.captured === true && item.currency === "INR"
        : item.status === "processed";
      if (observed) latest = Math.max(latest, time);
      if (item.status === "failed" && time >= now - 15 * minute) failures++;
    }
    return {
      status: "verified",
      lastAt: latest ? new Date(latest).toISOString() : null,
      failures,
    };
  } catch {
    // Never log network exceptions or headers.
    return { status: "unverified" };
  }
}

async function pendingOrders(mode) {
  const Order = require("../models/Order");
  if (Order.db.readyState !== 1) return null;
  const now = Date.now();
  return Order.countDocuments({
    "metadata.demo": mode === "TEST",
    status: "payment-pending",
    "payment.status": "pending",
    "payment.gateway": "razorpay",
    createdAt: { $gte: new Date(now - 1440 * minute), $lt: new Date(now - 20 * minute) },
  }).maxTimeMS(2000).exec();
}

async function inspect({ env = process.env, request = fetch, pending = pendingOrders } = {}) {
  const mode = getRazorpayMode(env).toUpperCase();
  const production = isRazorpayProduction(env);
  const configured = isRazorpayConfigured(env);
  const webhookConfigured = hasRazorpayWebhookSecret(env);
  const alerts = [];
  let payments, settlements;
  if (production && mode === "TEST") {
    alerts.push("Production has Test keys. Customers cannot pay until Live keys are configured.");
  } else if (!configured) {
    alerts.push("Check the Razorpay key pair and deployment mode.");
  }
  if (!webhookConfigured) alerts.push("Configure a separate signing secret for Razorpay webhooks.");
  if (configured) {
    const credentials = env.RAZORPAY_KEY_ID.trim() + ":" + env.RAZORPAY_KEY_SECRET.trim();
    const authorization = "Basic " + Buffer.from(credentials).toString("base64");
    [payments, settlements] = await Promise.all([
      sample("payments", authorization, request),
      mode === "LIVE" ? sample("settlements", authorization, request) : null,
    ]);
    if (payments.status !== "unverified") {
      recordRazorpayAuth(payments.status === "verified", env);
    }
    if (payments.status === "rejected") alerts.push("Razorpay rejected the payment credentials.");
    if (payments.status === "unverified") alerts.push("Payment API access could not be verified.");
    if (payments.failures >= 3) alerts.push("Multiple payments failed in the last 15 minutes. Check Razorpay.");
    if (settlements && settlements.status !== "verified") {
      alerts.push("Settlement history could not be checked. Review the Razorpay dashboard.");
    }
    if (settlements?.failures) alerts.push("A recent settlement failed. Check Razorpay.");
  }
  if (mode !== "UNVERIFIED") {
    const count = await pending(mode).catch(() => null);
    if (count === null) alerts.push("Recent pending orders could not be checked.");
    else if (count > 0) {
      alerts.push(`Review pending payments aged 20 minutes to 24 hours (${count}). Some carts may have been abandoned.`);
    }
  }
  return {
    mode,
    checkedAt: new Date().toISOString(),
    authentication: payments?.status || "unverified",
    checkoutEnabled: checkoutPaymentAvailable(env) && payments?.status !== "rejected",
    webhookConfigured,
    // These are provider entity creation times for the latest sampled captured
    // payment and processed settlement, not payout timestamps or bank receipts.
    lastCaptureAt: payments?.lastAt || null,
    lastSettlementAt: settlements?.lastAt || null,
    merchantActivation: "unverified",
    bankVerification: "unverified",
    settlementEligibility: "unverified",
    alerts,
  };
}

let snapshot, inFlight;
function current() {
  const alerts = [...snapshot.alerts];
  if (failedWebhookAt && Date.now() - failedWebhookAt < 15 * minute) {
    alerts.push("A signed Razorpay webhook failed to process in the last 15 minutes.");
  }
  return { ...snapshot, lastWebhookAt, alerts };
}

async function read() {
  if (!snapshot || Date.now() - Date.parse(snapshot.checkedAt) > minute) {
    inFlight ??= inspect().then((result) => { snapshot = result; }).finally(() => { inFlight = null; });
    await inFlight;
  }
  return current();
}

// The existing operations notifier sends counts only, to a configured active
// administrator, with deduplication and cooldown. No network calls here.
function activeAlerts() {
  return snapshot ? current().alerts.map((message) => message.replace(/\(\d+\)/, "")) : [];
}

function start() {
  let previous;
  async function check() {
    try {
      const health = await read();
      // Log only a fixed vocabulary at startup and on status changes.
      const summary = [
        "mode=" + health.mode,
        "authentication=" + health.authentication,
        "checkoutEnabled=" + health.checkoutEnabled,
        "webhookConfigured=" + health.webhookConfigured,
        "captureObserved=" + Boolean(health.lastCaptureAt),
        "settlementObserved=" + Boolean(health.lastSettlementAt),
        "alerts=" + health.alerts.length,
      ].join(" ");
      if (summary !== previous) console.info("Razorpay health", summary);
      previous = summary;
    } catch {
      console.warn("Razorpay health could not be checked.");
    }
  }
  void check();
  const timer = setInterval(check, 5 * minute);
  timer.unref();
  return () => {
    clearInterval(timer);
    return inFlight?.catch(() => {});
  };
}

const lastObservation = () => snapshot ? {
  checkedAt: new Date(snapshot.checkedAt), alerts: current().alerts.length,
  mode: snapshot.mode, checkoutEnabled: snapshot.checkoutEnabled,
} : null;
module.exports = { activeAlerts, inspect, read, recordWebhook, start, lastObservation };
