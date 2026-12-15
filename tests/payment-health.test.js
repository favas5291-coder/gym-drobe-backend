"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { createHmac } = require("node:crypto");
const { inspect, recordWebhook, read } = require("../utils/paymentHealth");

const env = {
  NODE_ENV: "production",
  RAZORPAY_KEY_ID: "rzp_live_privatefixture",
  RAZORPAY_KEY_SECRET: "privatefixture",
  RAZORPAY_WEBHOOK_SECRET: "privatefixtureWebhook",
};
const pending = async () => 0;
const timestamp = Math.floor(Date.now() / 1000) - 20;
const payment = {
  id: "privatefixture",
  created_at: timestamp,
  captured: true,
  status: "captured",
  currency: "INR",
};
const settlement = {
  utr: "privatefixture",
  created_at: timestamp - 100,
  status: "processed",
};

test("admin health checks use bounded GETs and keep financial data out of the report", async () => {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    return Response.json({ items: url.includes("payments")
      ? [payment, { ...payment, captured: false, created_at: timestamp + 1 }]
      : [settlement, { ...settlement, status: "pending", created_at: timestamp }] });
  };
  const report = await inspect({ env, request, pending });
  assert.deepEqual(calls.map((call) => call.url), [
    "https://api.razorpay.com/v1/payments?count=25",
    "https://api.razorpay.com/v1/settlements?count=25",
  ]);
  for (const { options } of calls) {
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    assert.ok(!JSON.stringify(report).includes(options.headers.Authorization));
  }
  assert.equal(report.mode, "LIVE");
  assert.equal(report.authentication, "verified");
  assert.equal(report.checkoutEnabled, true);
  assert.equal(report.lastCaptureAt, new Date(timestamp * 1000).toISOString());
  assert.equal(report.lastSettlementAt, new Date((timestamp - 100) * 1000).toISOString());
  for (const field of ["merchantActivation", "bankVerification", "settlementEligibility"]) {
    assert.equal(report[field], "unverified");
  }
  assert.deepEqual(report.alerts, []);
  assert.doesNotMatch(JSON.stringify(report), /privatefixture/);
});

test("invalid keys, Test in production, or missing webhook cannot yield enabled production checkout", async () => {
  let calls = 0;
  const request = async () => { calls++; return Response.json({ items: [] }); };
  for (const [key, expected] of [["", "UNVERIFIED"], ["rzp_test_fixture", "TEST"]]) {
    const report = await inspect({ env: { ...env, RAZORPAY_KEY_ID: key }, request, pending });
    assert.equal(report.mode, expected);
    assert.equal(report.checkoutEnabled, false);
    assert.equal(report.authentication, "unverified");
    assert.ok(report.alerts.length > 0);
  }
  assert.equal(calls, 0);
  const missing = await inspect({ env: { ...env, RAZORPAY_WEBHOOK_SECRET: "" }, request, pending });
  assert.equal(missing.checkoutEnabled, false);
  assert.equal(missing.webhookConfigured, false);
  const sandbox = await inspect({ env: { ...env, GYMDROBE_ENV: "staging", RAZORPAY_KEY_ID: "rzp_test_fixture" }, request, pending });
  assert.equal(sandbox.mode, "TEST");
  assert.equal(sandbox.lastSettlementAt, null);
  assert.equal(calls, 3);
});

test("credential failure, unreadable samples and an unavailable order database are explicit and redacted", async () => {
  for (const [request, status] of [
    [async () => new Response("privatefixture", { status: 401 }), "rejected"],
    [async () => { throw Error("privatefixture"); }, "unverified"],
    [async () => Response.json({ error: "privatefixture" }), "unverified"],
  ]) {
    const report = await inspect({ env, request, pending: async () => { throw Error("privatefixture"); } });
    assert.equal(report.authentication, status);
    if (status === "rejected") assert.equal(report.checkoutEnabled, false);
    assert.equal(report.lastCaptureAt, null);
    assert.equal(report.lastSettlementAt, null);
    assert.match(report.alerts.join(" "), /pending orders could not/);
    assert.doesNotMatch(JSON.stringify(report), /privatefixture/);
  }
});

test("isolated live-mode fixtures alert on failure clusters and stale pending orders", async () => {
  const request = async () => Response.json({ items: Array(3).fill({ ...payment, status: "failed" }) });
  const report = await inspect({ env, request, pending: async () => 4 });
  assert.match(report.alerts.join(" "), /Multiple payments failed/);
  assert.match(report.alerts.join(" "), /pending payments.*\(4\)/);
  assert.equal(report.lastCaptureAt, null);
});

test("payment health requires a signed-in active admin and never caches HTTP responses", async (t) => {
  const { app } = require("../server");
  const User = require("../models/User");
  const userId = "507f1f77bcf86cd799439011";
  let role = "customer";
  t.mock.method(User, "findById", () => ({ select: async () => ({ _id: userId, role, isActive: true }) }));
  const saved = {
    JWT_SECRET: process.env.JWT_SECRET,
    RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
    RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET,
  };
  process.env.JWT_SECRET = "privatefixture";
  process.env.RAZORPAY_KEY_ID = "";
  process.env.RAZORPAY_WEBHOOK_SECRET = env.RAZORPAY_WEBHOOK_SECRET;
  const token = jwt.sign({ userId }, process.env.JWT_SECRET);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/payments/admin/health`;
  const options = { headers: { Authorization: "Bearer " + token } };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, options)).status, 403);
  role = "admin";
  const response = await fetch(url, options);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const data = await response.json();
  assert.equal(data.health.mode, "UNVERIFIED");
  assert.equal(data.health.lastWebhookAt, null);
  const body = JSON.stringify({ event: "health.fixture" });
  const deliver = (secret) => fetch(new URL("/api/payment-webhooks/razorpay", url), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
    body,
  });
  assert.equal((await deliver("invalid")).status, 400);
  assert.equal((await read()).lastWebhookAt, null);
  assert.equal((await deliver(env.RAZORPAY_WEBHOOK_SECRET)).status, 200);
  recordWebhook(false);
  const cached = await read();
  assert.ok(cached.lastWebhookAt);
  assert.match(cached.alerts.join(" "), /signed Razorpay webhook/);
  assert.doesNotMatch(JSON.stringify(data), /privatefixture/);
});
