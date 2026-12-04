"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Product = require("../../models/Product");
const Order = require("../../models/Order");
const { M } = require("../../utils/marketplace/service");

module.exports = async function productCodAcceptance({ base, admin, alice, publish, token, gateway, fixture }) {
  const api = base.replace("/marketplace", "");
  const jsonHeaders = { "Content-Type": "application/json" };
  async function post(route, body, headers = {}) {
    const response = await fetch(api + route, {
      method: "POST", headers: { ...jsonHeaders, ...headers }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  const success = result => {
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.data;
  };
  async function webhook(event, payment) {
    const body = { event, payload: { payment: { entity: payment } } };
    const signature = crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(JSON.stringify(body)).digest("hex");
    success(await post("/payment-webhooks/razorpay", body, { "x-razorpay-signature": signature }));
  }
  const prices = fixture.prices.map(price => ({ ...price, customerUnitAmount: 59900 }));
  let listing = await publish(alice, "Fixture product with fixed COD advance", prices);
  async function review(advance) {
    const route = "/marketplace/admin/listings/" + listing.id + "/review";
    const terms = { decision: "published", reason: "Review synthetic customer COD terms", revision: listing.revision,
      prices, codAdvancePaise: advance };
    assert.equal((await post(route, terms, { Authorization: "Bearer " + token(alice) })).status, 403);
    listing = success(await post(route, terms, { Authorization: "Bearer " + token(admin) })).listing;
    assert.equal(listing.live.codAdvancePaise, advance);
    const read = await fetch(api + "/products/admin/" + listing.productId, {
      headers: { Authorization: "Bearer " + token(admin) },
    });
    assert.equal((await read.json()).product.codAdvancePaise, advance);
  }
  const guest = await post("/payments/guest-session", {});
  assert.equal(guest.status, 201);
  for (const actor of [{ Authorization: "Bearer " + token(alice) }, { "X-GymDrobe-Guest": guest.data.guestToken }]) {
    await review(9900);
    const stock = (await Product.findById(listing.productId)).variants.Black.M;
    const providerOrders = gateway.orders.size;
    const body = {
      checkoutToken: crypto.randomUUID(), paymentMethod: "cod-partial", deliveryMethod: "standard",
      shippingAddress: fixture.shippingAddress, items: [{
        id: listing.productId, quantity: 1, selectedSize: "M", selectedColor: "Black",
        price: 1, codAdvancePaise: 100,
      }],
    };
    const { quote } = success(await post("/payments/checkout/quote", body, actor));
    assert.equal(quote.pricing.finalTotal, 599);
    assert.equal(quote.payment.advanceBasis, "product");
    assert.equal(quote.payment.amountToPayNow, 99);
    assert.equal(quote.payment.amountDue, 500);
    body.expectedTotal = quote.pricing.finalTotal;
    const start = () => post("/payments/razorpay/order", body, actor);
    assert.equal((await start()).data.code, "CHECKOUT_ADVANCE_CHANGED");
    body.expectedAdvanceAmount = 1;
    assert.equal((await start()).data.code, "CHECKOUT_ADVANCE_CHANGED");
    body.expectedAdvanceAmount = quote.payment.amountToPayNow;
    const started = success(await start());
    const gatewayId = started.razorpayOrderId;
    assert.equal(started.amountRupees, 99);
    // The shopper closes the gateway without paying and reopens checkout.
    assert.equal(success(await start()).razorpayOrderId, gatewayId);
    assert.equal((await Product.findById(listing.productId)).variants.Black.M, stock);
    const failure = { id: "pay_" + crypto.randomBytes(8).toString("hex"), order_id: gatewayId,
      entity: "payment", status: "failed", captured: false, amount: 9900, currency: "INR" };
    gateway.payments.set(failure.id, failure);
    await webhook("payment.failed", failure);
    assert.equal((await Order.findOne({ checkoutToken: body.checkoutToken })).payment.status, "failed");
    assert.equal(success(await start()).razorpayOrderId, gatewayId);
    const proof = gateway.capture(gatewayId);
    // Catalogue terms may change while the shopper is at the gateway.
    await review(10900);
    const verify = () => post("/payments/razorpay/verify", { ...proof, checkoutToken: body.checkoutToken }, actor);
    success(await verify());
    success(await verify());
    const captured = gateway.payments.get(proof.razorpay_payment_id);
    await webhook("payment.captured", captured);
    await webhook("payment.captured", captured);
    await webhook("payment.failed", failure);
    const orders = await Order.find({ checkoutToken: body.checkoutToken });
    assert.equal(orders.length, 1);
    const [order] = orders;
    assert.equal(order.status, "confirmed");
    assert.equal(order.payment.amountPaid, 99);
    assert.equal(order.payment.grossCollected, 99);
    assert.equal(order.payment.amountDue, 500);
    assert.equal(order.payment.balanceStatus, "pending");
    assert.equal(order.items[0].codAdvancePaise, 9900);
    assert.equal(gateway.orders.size, providerOrders + 1);
    assert.equal((await Product.findById(listing.productId)).variants.Black.M, stock - 1);
    assert.equal(await M.Entitlement.countDocuments({ order: order._id }), 1);
    assert.equal(await M.Fulfilment.countDocuments({ order: order._id }), 1);
  }
};
