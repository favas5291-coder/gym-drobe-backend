"use strict";
// Links transfer a selection only. The customer must still review delivery
// and pay via normal checkout. No order, inventory hold or payment is created.
const mongoose = require("mongoose");
const { randomBytes, createHash } = require("node:crypto");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const { loadCheckoutReview } = require("../utils/checkoutReview");
const { checkoutPaymentAvailable } = require("../config/razorpay");

const schema = new mongoose.Schema({
  actor: mongoose.Schema.Types.ObjectId,
  account: mongoose.Schema.Types.ObjectId,
  digest: { type: String, required: true, unique: true, select: false },
  expiresAt: { type: Date, expires: 0 },
  usedAt: Date,
  selection: mongoose.Schema.Types.Mixed,
  signature: String,
}, { timestamps: true });
const Draft = mongoose.model("AssistedCheckout", schema);
const hash = value => createHash("sha256").update(value).digest("hex");
const invalid = (message, status = 400) => {
  throw Object.assign(new Error(message), { gymdrobe: true, status });
};
function sanitize(body) {
  const { items, pincode, deliveryMethod, paymentMethod } = body || {};
  if (typeof pincode !== "string" || !/^[1-9]\d{5}$/.test(pincode) ||
      !Array.isArray(items) || !items.length || items.length > 50 ||
      !["standard","express"].includes(deliveryMethod) ||
      !["razorpay","cod-partial"].includes(paymentMethod)) invalid("Check the delivery PIN and order details.");
  const option = v => v == null || v === "" ? null :
    typeof v === "string" && v.length <= 150 ? v : invalid("Check product options.");
  return { pincode, deliveryMethod, paymentMethod, items: items.map(row => {
    if (typeof row?.id !== "string" || !/^[a-f0-9]{24}$/i.test(row.id) ||
        !Number.isSafeInteger(row.quantity) || row.quantity < 1 || row.quantity > 99)
      invalid("Check the product and quantity.");
    return { id: row.id, quantity: row.quantity, selectedSize: option(row.selectedSize),
      selectedColor: option(row.selectedColor) };
  }) };
}
function signature(quote) {
  return hash(JSON.stringify([quote.items.map(i => [i.product,i.sku,i.selectedSize,
    i.selectedColor,i.quantity,i.price]), quote.pricing, quote.payment]));
}
function handlers(review = loadCheckoutReview, available = checkoutPaymentAvailable) {
  async function check(selection) {
    const { quote } = await review(selection);
    if (!available() || quote.inventoryReserved !== false ||
        quote.deliveryReview?.available !== true ||
        (selection.paymentMethod === "cod-partial" && quote.prepaidOnly))
      invalid("Checkout is unavailable for this selection. Check payment and delivery.",409);
    return quote;
  }
  return {
    async issue(req, res) {
      const selection = sanitize(req.body);
      const account = req.body.account || null;
      if (req.body.authorized !== true) invalid("Confirm customer authorization.");
      if (account && (!mongoose.isObjectIdOrHexString(account) ||
         !await require("../models/User").exists({_id:account,isActive:{$ne:false},role:{$ne:"admin"}})))
        invalid("Choose an active customer.");
      const quote = await check(selection);
      if (req.body.signature !== signature(quote))
        return res.json({ success:true, quote, signature:signature(quote) });
      const secret = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + 30 * 60000);
      await Draft.create({actor:req.user._id,account,digest:hash(secret),selection,expiresAt,signature:signature(quote)});
      return res.status(201).json({success:true,secret,expiresAt});
    },
    async redeem(req, res) {
      const secret = req.body?.secret;
      const expired = "This link is invalid, expired or already used.";
      if (typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) invalid(expired,410);
      const filter = {digest:hash(secret), usedAt:null, expiresAt:{$gt:new Date()}};
      const draft = await Draft.findOne(filter).lean();
      if (!draft) invalid(expired,410);
      if (draft.account && String(draft.account) !== String(req.user?._id))
        invalid("Sign in to the customer account for this link.",403);
      const quote = await check(draft.selection);
      if (signature(quote) !== draft.signature)
        invalid("The price or delivery terms changed. Request an updated link.",409);
      const now = new Date();
      const result = await Draft.updateOne({...filter,expiresAt:{$gt:now}},{$set:{usedAt:now}});
      if (!result.modifiedCount) invalid(expired,410);
      return res.json({success:true,selection:draft.selection,quote});
    },
  };
}
function safely(fn) {
  return (req,res) => fn(req,res).catch(error => res.status(error.gymdrobe ? error.status || 400 : 503)
    .json({success:false,message:error.gymdrobe ? error.message : "Could not verify checkout. Try again later."}));
}
function mount(router) {
  const api = handlers();
  router.post("/admin/assisted-checkout", protect, adminOnly, safely(api.issue));
  router.post("/assisted-checkout/redeem", (req,res,next) =>
    req.headers.authorization ? protect(req,res,next) : next(), safely(api.redeem));
}
module.exports = { mount, handlers, sanitize, Draft };
