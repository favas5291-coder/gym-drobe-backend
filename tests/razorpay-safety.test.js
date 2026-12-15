"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const gateway = require("../config/razorpay");

const fixture = {
  RAZORPAY_KEY_ID: "rzp_test_Fixture",
  RAZORPAY_KEY_SECRET: "fixture-private",
  RAZORPAY_WEBHOOK_SECRET: "fixture-webhook",
};

function configure(t, overrides = {}) {
  for (const [name, value] of Object.entries({
    GYMDROBE_ENV: "production",
    ...fixture,
    ...overrides,
  })) {
    const old = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (old == null) delete process.env[name];
      else process.env[name] = old;
    });
  }
  t.after(() => gateway.recordRazorpayAuth(true));
}

test("all production routes block Test credentials and allow a complete Live configuration", () => {
  for (const environment of [
    { GYMDROBE_ENV: "Production" },
    { NODE_ENV: "production" },
    { RENDER: "true" },
    { FRONTEND_URL: "https://www.gymdrobe.com/" },
    { FRONTEND_URL: "https://gymdrobe.com" },
  ]) {
    const env = { ...environment, ...fixture };
    assert.equal(gateway.getRazorpayMode(env), "test");
    assert.equal(gateway.checkoutPaymentAvailable(env), false);
    const live = { ...env, RAZORPAY_KEY_ID: "rzp_live_Fixture" };
    assert.equal(gateway.getRazorpayMode(live), "live");
    assert.equal(gateway.checkoutPaymentAvailable(live), true);
    for (const change of [
      { RAZORPAY_KEY_SECRET: "" },
      { RAZORPAY_KEY_SECRET: "replace-with-real-secret" },
      { RAZORPAY_KEY_SECRET: "rzp_test_Fixture" },
      { RAZORPAY_KEY_ID: "rzp_test_replace_me" },
      { RAZORPAY_WEBHOOK_SECRET: "" },
      { RAZORPAY_WEBHOOK_SECRET: fixture.RAZORPAY_KEY_SECRET },
    ]) {
      assert.equal(gateway.checkoutPaymentAvailable({ ...live, ...change }), false);
    }
  }
});

test("isolated staging permits only test credentials even on a production Node runtime", () => {
  const env = { GYMDROBE_ENV: "staging", NODE_ENV: "production", RENDER: "true", ...fixture };
  assert.equal(gateway.checkoutPaymentAvailable(env), true);
  assert.equal(gateway.checkoutPaymentAvailable({ ...env, RAZORPAY_KEY_ID: "rzp_live_Fixture" }), false);
});

test("production test keys cannot construct the SDK or retrieve an ID", t => {
  configure(t);
  assert.throws(gateway.getRazorpayKeyId, { code: "RAZORPAY_NOT_CONFIGURED" });
  assert.throws(gateway.getRazorpayClient, { code: "RAZORPAY_NOT_CONFIGURED" });
});

test("rejected credentials pause checkout but allow confirmation reads and automatic recovery", t => {
  configure(t, { RAZORPAY_KEY_ID: "rzp_live_Fixture" });
  const now = Date.now();
  const date = t.mock.method(Date, "now", () => now);
  gateway.recordRazorpayAuth(false);
  assert.equal(gateway.checkoutPaymentAvailable(), false);
  assert.throws(() => gateway.getRazorpayKeyId({ forCheckout: true }), { code: "RAZORPAY_NOT_CONFIGURED" });
  assert.doesNotThrow(gateway.getRazorpayKeyId);
  date.mock.mockImplementation(() => now + 61_000);
  assert.equal(gateway.checkoutPaymentAvailable(), true);
  gateway.recordRazorpayAuth(false);
  assert.equal(gateway.checkoutPaymentAvailable(), false);
  gateway.recordRazorpayAuth(true);
  assert.equal(gateway.checkoutPaymentAvailable(), true);
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  assert.equal(gateway.checkoutPaymentAvailable(), false);
  assert.doesNotThrow(gateway.getRazorpayKeyId);
});

test("a saved test payment is never returned as a verified live payment", async () => {
  const { createPaymentRecovery } = require("../utils/paymentRecovery");
  const recover = createPaymentRecovery({ getRazorpayKeyId: () => "rzp_live_Fixture" });
  await assert.rejects(recover({
    status: "confirmed", metadata: { demo: true, inventoryReserved: true },
    paymentMethod: "razorpay", pricing: { finalTotal: 598, totalAfterCoupon: 499 },
    payment: {
      method: "razorpay", amountPaid: 598, amountDue: 0, totalAmount: 598, status: "paid",
      verifiedAt: new Date(), razorpayPaymentId: "pay_Captured",
    },
  }), { code: "PAYMENT_MODE_CHANGED" });
});

test("signed repeated captured webhooks reconcile once, reject altered bytes and mixed modes", async t => {
  configure(t, { RAZORPAY_KEY_ID: "rzp_live_Fixture" });
  const Order = require("../models/Order");
  const paymentController = require("../middleware/controllers/paymentController");
  const order = {
    _id: "fixture", status: "payment-pending", metadata: { demo: true },
    pricing: { finalTotal: 598, currency: "INR" },
    payment: { method: "razorpay", totalAmount: 598, razorpayOrderId: "order_Fixture" },
  };
  const entity = { id: "pay_Fixture", order_id: "order_Fixture" };
  const payment = { ...entity, currency: "INR", amount: 59800, status: "captured", captured: true };
  const read = t.mock.method(Order, "findOne", async () => order);
  t.mock.method(gateway, "getRazorpayClient", () => ({ payments: { fetch: async () => payment } }));
  const finalize = t.mock.method(paymentController, "finalizeCapturedPayment", async () => {
    order.status = "confirmed";
    order.metadata.inventoryReserved = true;
    order.payment.verifiedAt = new Date();
    order.payment.status = "paid";
    order.payment.razorpayPaymentId = entity.id;
  });
  const path = require.resolve("../middleware/controllers/paymentWebhookController");
  delete require.cache[path];
  t.after(() => { delete require.cache[path]; });
  const { razorpayWebhook } = require(path);
  const body = Buffer.from(JSON.stringify({ event: "payment.captured", payload: { payment: { entity } } }));
  const signature = crypto.createHmac("sha256", fixture.RAZORPAY_WEBHOOK_SECRET).update(body).digest("hex");
  const run = async (raw = body) => {
    const response = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json() {} };
    await razorpayWebhook({ body: raw, headers: { "x-razorpay-signature": signature } }, response);
    return response.statusCode;
  };
  assert.equal(await run(Buffer.concat([body, Buffer.from(" ")])), 400);
  assert.equal(read.mock.callCount(), 0);
  t.mock.method(console, "error", () => {});
  assert.equal(await run(), 503);
  order.metadata.demo = false;
  payment.amount = 123;
  assert.equal(await run(), 503);
  assert.equal(finalize.mock.callCount(), 0);
  payment.amount = 59800;
  assert.equal(await run(), 200);
  assert.equal(await run(), 200);
  assert.equal(finalize.mock.callCount(), 1);
});

test("production with Test credentials shows a safe quote and rejects checkout before writing an order", async t => {
  configure(t);
  const Order = require("../models/Order");
  const review = require("../utils/checkoutReview");
  t.mock.method(review, "loadCheckoutReview", async () => ({ quote: { pricing: { finalTotal: 598 } } }));
  const path = require.resolve("../middleware/controllers/paymentController");
  delete require.cache[path];
  t.after(() => { delete require.cache[path]; });
  const { getCheckoutQuote, createRazorpayOrder } = require(path);
  const initialized = t.mock.method(Order, "init", async () => { throw new Error("unexpected DB call"); });
  t.mock.method(console, "error", () => {});
  const response = {
    set() {}, statusCode: 200, status(status) { this.statusCode = status; return this; },
    json(data) { return data; },
  };
  const { quote } = await getCheckoutQuote({ body: {} }, response);
  assert.deepEqual(quote, { pricing: { finalTotal: 598 }, checkoutPaymentAvailable: false });
  for (const paymentMethod of ["razorpay", "cod-partial"]) {
    const result = await createRazorpayOrder({
      guestSession: { _id: "507f1f77bcf86cd799439012" },
      body: { checkoutToken: "fixture", paymentMethod },
    }, response);
    assert.equal(response.statusCode, 503);
    assert.equal(result.code, "RAZORPAY_NOT_CONFIGURED");
    assert.doesNotMatch(JSON.stringify(result), /rzp_|fixture/);
  }
  assert.equal(initialized.mock.callCount(), 0);
});

test("interrupted checkout reconciles a single verified capture and never charges a second time", async () => {
  const { createPaymentRecovery } = require("../utils/paymentRecovery");
  const order = {
    _id: "fixture", orderNumber: "receipt", status: "payment-pending", metadata: { demo: true },
    paymentMethod: "razorpay", pricing: { finalTotal: 598, totalAfterCoupon: 499 },
    payment: {
      method: "razorpay", status: "pending", amountPaid: 0, amountDue: 598,
      totalAmount: 598, razorpayOrderId: "order_Fixture",
    },
  };
  const payment = {
    order_id: "order_Fixture", id: "pay_Fixture", amount: 59800,
    currency: "INR", status: "authorized",
  };
  const client = {
    orders: {
      fetch: async id => ({ id, amount: 59800, currency: "INR", receipt: order.orderNumber }),
      fetchPayments: async () => ({ count: 1, items: [payment] }),
    },
    payments: { fetch: async () => payment },
  };
  let completions = 0;
  const recover = createPaymentRecovery({
    Order: { countDocuments: () => ({ maxTimeMS: async () => 1 }) },
    getRazorpayKeyId: () => fixture.RAZORPAY_KEY_ID,
    getRazorpayClient: () => client,
    finalizeCapturedPayment: async () => {
      completions++;
      order.status = "confirmed";
      order.metadata.inventoryReserved = true;
      Object.assign(order.payment, {
        status: "paid", amountPaid: 598, amountDue: 0,
        verifiedAt: new Date(), razorpayPaymentId: payment.id,
      });
      return order;
    },
  });
  assert.equal((await recover(order)).state, "authorized");
  payment.status = "captured";
  payment.captured = false;
  await assert.rejects(recover(order), { code: "PAYMENT_HISTORY_REVIEW" });
  payment.captured = true;
  assert.equal((await recover(order, { apply: false })).state, "captured");
  assert.equal(completions, 0);
  const results = await Promise.all([recover(order), recover(order)]);
  assert.ok(results.every(result => result.state === "verified"));
  assert.equal((await recover(order)).state, "verified");
  assert.equal(completions, 1);
});
