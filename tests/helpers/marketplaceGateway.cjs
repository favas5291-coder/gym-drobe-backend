"use strict";
// Synthetic Razorpay boundary only. No network/provider SDK is loaded.
const crypto=require("node:crypto");
module.exports=function installFixtureGateway(){const orders=new Map(),payments=new Map();process.env.RAZORPAY_KEY_ID="rzp_test_MarketplaceFixture";process.env.RAZORPAY_KEY_SECRET=crypto.randomBytes(32).toString("hex");
 class FixtureGateway{constructor(){this.orders={create:async row=>{const value={...row,id:"order_"+crypto.randomBytes(8).toString("hex"),entity:"order",status:"created",amount_paid:0,amount_due:row.amount,attempts:0};orders.set(value.id,value);return {...value};},fetch:async id=>{if(!orders.has(id))throw new Error("Unknown fixture order");return {...orders.get(id)};},all:async({receipt})=>({items:[...orders.values()].filter(o=>o.receipt===receipt)}),fetchPayments:async id=>({items:[...payments.values()].filter(p=>p.order_id===id)})};this.payments={fetch:async id=>{if(!payments.has(id))throw new Error("Unknown fixture payment");return {...payments.get(id)};},capture:async()=>{throw new Error("Fixture only creates captured payments explicitly.");},refund:async()=>{throw new Error("Refund execution is forbidden in this fixture.");}};}}
 const target=require.resolve("razorpay");require.cache[target]={id:target,filename:target,loaded:true,exports:FixtureGateway};
 // Stock-loss refunds use a direct HTTP POST, bypassing the SDK. Keep even
 // malformed provider requests local, and exercise the real reconciliation path.
 const refunds = new Map();
 const originalFetch = globalThis.fetch;
 const fixtureFetch = async (input, options) => {
   const url = new URL(input instanceof Request ? input.url : input);
   if (!/(^|\.)razorpay\.com\.?$/i.test(url.hostname))
     return originalFetch(input, options);
   const request = new Request(input, options);
   const match = /^\/v1\/payments\/(pay_[a-zA-Z0-9]+)\/refund$/.exec(url.pathname);
   const key = request.headers.get("x-refund-idempotency");
   const payment = match && payments.get(match[1]);
   if (url.origin !== "https://api.razorpay.com" || request.method !== "POST" ||
       !payment || !key || !key.startsWith("GD-STOCK-"))
     throw Error("Unexpected provider request blocked by fixture");
   const { amount, notes } = await request.json();
   if (amount !== payment.amount || notes?.reason !== "paid_stock_unavailable")
     throw Error("Unexpected refund amount or reason");
   if (!refunds.has(key)) refunds.set(key, {
     id: "rfnd_" + crypto.randomBytes(8).toString("hex"),
     payment_id: payment.id, amount, currency: payment.currency, status: "pending",
   });
   const record = refunds.get(key);
   if (record.payment_id !== payment.id) throw Error("Refund key reused across payments");
   return Response.json(record);
 };
 globalThis.fetch = fixtureFetch;
 const restoreFetch = () => {
   if (globalThis.fetch === fixtureFetch) globalThis.fetch = originalFetch;
 };
 return {orders,payments,refunds,restoreFetch,capture(orderId){const o=orders.get(orderId);if(!o)throw new Error("Unknown fixture gateway order");const existing=[...payments.values()].find(p=>p.order_id===orderId);const payment=existing||{id:"pay_"+crypto.randomBytes(8).toString("hex"),entity:"payment",order_id:orderId,amount:o.amount,currency:o.currency,status:"captured",captured:true,amount_refunded:0,method:"card",email:"customer@example.test",contact:"9876543210",created_at:Math.floor(Date.now()/1000)};payments.set(payment.id,payment);Object.assign(o,{status:"paid",amount_paid:o.amount,amount_due:0});return {razorpay_order_id:orderId,razorpay_payment_id:payment.id,razorpay_signature:crypto.createHmac("sha256",process.env.RAZORPAY_KEY_SECRET).update(orderId+"|"+payment.id).digest("hex")};}};
};
