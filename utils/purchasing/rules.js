"use strict";
const { isDeepStrictEqual: same } = require("node:util");
const crypto = require("node:crypto");
const { revenue, review, manualItem } = require("../partner/manualLine");
const { deliveryLine } = require("../supplierAddress");
const keys = [
  "perOrderPaise",
  "dailyPaise",
  "minContributionPaise",
  "maxShippingPaise",
  "expensesPaise",
];
const int = (value, min = 0) =>
  Number.isSafeInteger(value) && value >= min && value <= 1e9;
function check(valid, reason) {
  if (!valid) throw Object.assign(new Error(reason), { purchaseInput: true });
}
function limits(body) {
  const out = {};
  for (const key of keys) {
    check(
      int(
        body[key],
        key === "expensesPaise" || key === "maxShippingPaise" ? 0 : 1,
      ),
      "Review spending limits and enter whole paise.",
    );
    out[key] = body[key];
  }
  check(
    out.dailyPaise >= out.perOrderPaise,
    "Daily spending limit must cover one order.",
  );
  return out;
}
function eligible(connection, supplier) {
  return Boolean(
    connection?.dispatchConfirmed === true &&
    !connection.paused &&
    connection.pricingBasis !== "supplierCost" &&
    connection.currency === "INR" &&
    String(supplier?._id) === String(connection.supplier) &&
    supplier.status === "active" &&
    supplier.verification?.status === "verified" &&
    !supplier.marketplaceAccount &&
    !supplier.portalWorkspace &&
    supplier.fulfillment?.dispatchToCustomer === true,
  );
}
function verifiedOrder(order, manual = false) {
  const payment = order?.payment;
  const amount = Math.round(order?.pricing?.finalTotal * 100);
  return Boolean(
    ["confirmed", "processing"].includes(order?.status) &&
    order.cancellation?.status === "not-cancelled" &&
    order.refund?.status === "not-requested" &&
    order.refund?.submissionState === "not-started" &&
    order.metadata?.demo === false &&
    order.metadata.inventoryReserved === true &&
    order.returnRequest?.status === "not-requested" &&
    !order.marketplaceResolutions?.length &&
    order.pricing?.currency === "INR" &&
    int(amount, 1) &&
    payment?.method === "razorpay" &&
    payment.gateway === "razorpay" &&
    payment.status === "paid" &&
    payment.amountPaid === order.pricing.finalTotal &&
    payment.amountPaid === payment.totalAmount &&
    payment.amountDue === 0 &&
    payment.refundedAmount === 0 &&
    /^pay_[a-zA-Z0-9]+$/.test(payment.razorpayPaymentId) &&
    /^order_[a-zA-Z0-9]+$/.test(payment.razorpayOrderId) &&
    payment.transactionId === payment.razorpayPaymentId &&
    Number(payment.verifiedAt) <= Date.now() &&
    Number(payment.verifiedAt) > (manual ? 0 : Date.now() - 86400000) &&
    payment.amountsReconciled === true &&
    payment.grossCollected === payment.amountPaid,
  );
}
function destination(order) {
  const {
    fullName,
    phone,
    addressLine,
    landmark = "",
    city,
    state,
    pincode,
  } = order.shippingAddress || {};
  check(
    [fullName, addressLine, city, state].every(
      (v) =>
        typeof v === "string" &&
        v.trim() &&
        v.length <= 500 &&
        !/[\x00-\x1f\x7f]/.test(v),
    ) &&
      /\p{L}/u.test(fullName) &&
      /[\p{L}\p{N}]/u.test(addressLine) &&
      /\p{L}/u.test(city) &&
      /\p{L}/u.test(state) &&
      typeof landmark === "string" &&
      landmark.length <= 250 &&
      !/[\x00-\x1f]/.test(landmark) &&
      typeof phone === "string" &&
      /^(?:\+?91)?[6-9]\d{9}$/.test(phone) &&
      typeof pincode === "string" &&
      /^[1-9]\d{5}$/.test(pincode) &&
      (!order.shippingSnapshot ||
        order.shippingSnapshot.destinationPincode === pincode),
    "Check delivery details.",
  );
  const { locality = "", district = "" } = order.shippingAddress;
  check(
    [locality, district].every(value =>
      typeof value === "string" && value.length <= 100 && !/[\x00-\x1f\x7f]/.test(value)),
    "Check delivery details.",
  );
  const street = deliveryLine(order.shippingAddress);
  check(street.length <= 500, "Check delivery details.");
  // The ordering contract only supports standard delivery. Never silently
  // downgrade an express order or change the purchased payment terms.
  check(
    order.deliveryMethod === "standard" &&
      (!order.delivery || order.delivery.method === "standard") &&
      (!order.shippingSnapshot ||
        order.shippingSnapshot.paymentMethod === order.payment.method),
    "Confirm the requested delivery service and payment terms.",
  );
  return {
    fullName,
    phone,
    addressLine: street,
    landmark,
    city,
    state,
    pincode,
    country: "IN",
  };
}
function prepare(order, line, source, listing, now = Date.now()) {
  check(verifiedOrder(order), "Review payment, cancellation or return status.");
  const address = destination(order);
  const row = order.items[line.index];
  check(
    manualItem(row) &&
      !row.kit &&
      row.sourcing.variantId &&
      int(row.sourcing.sourceUnitPaise, 1) &&
      int(row.quantity, 1) &&
      row.quantity <= 5 &&
      String(row.sourcing.partnerListing) === String(listing?._id) &&
      listing?.publicationState === "published" &&
      listing.mrpMissing === false &&
      !listing.publicationHold &&
      !listing.overrides?.unpublish &&
      !source.awaitingPublication &&
      !listing.source?.publicationRestricted,
    "Review unusual quantity, product or variant.",
  );
  const verifiedAt = new Date(listing.lastVerified).getTime();
  check(
    Number.isFinite(verifiedAt) && verifiedAt <= now && now - verifiedAt <= 900000,
    "Verify the time of the last supplier check.",
  );
  const state = review(
    order,
    { ...line, status: "Awaiting purchase" },
    listing,
    source,
    now,
  );
  check(
    !state.urgent &&
      state.availability === "available" &&
      state.sourceUrl &&
      state.currentPrice > 0,
    "Verify stock, supplier price and variant match.",
  );
  // Even a matching colour and size are ambiguous if the identifier was
  // accidentally reused for another option by the catalogue feed.
  const matches = (listing.source?.variants || [listing.source]).filter(
    (v) => v?.id != null && String(v.id) === row.sourcing.variantId,
  );
  const [variant] = matches;
  check(
    matches.length === 1 &&
      listing.externalId &&
      (!row.sku ||
        !variant.sku ||
        String(row.sku).toUpperCase() === String(variant.sku).toUpperCase()),
    "Review product identifiers.",
  );
  const item = {
    productId: String(listing.externalId),
    variantId: String(variant.id),
    sku: String(variant.sku || ""),
    size: row.selectedSize || "",
    color: row.selectedColor || "",
    quantity: row.quantity,
  };
  const allocation = revenue(order, line.index);
  check(
    allocation &&
      int(allocation.selling, 1) &&
      int(allocation.customerShipping),
    "Check the customer payment allocation.",
  );
  return {
    address,
    item,
    revenue: allocation.selling + allocation.customerShipping,
    unitPaise: Math.round(state.currentPrice * 100),
  };
}
function validateQuote(input, policy, q, now = Date.now()) {
  limits(policy);
  const { item, reference, address, unitPaise, revenue } = input;
  check(
    q &&
      q.reference === reference &&
      typeof q.quoteId === "string" &&
      /^[a-zA-Z0-9_.-]{8,1024}$/.test(q.quoteId) &&
      q.currency === "INR" &&
      q.available === true &&
      q.deliverable === true &&
      q.pincode === address.pincode &&
      q.deliveryMethod === "standard" &&
      q.payment === "business-prepaid" &&
      (q.collectOnDelivery === undefined || q.collectOnDelivery === false) &&
      q.subscription === false &&
      q.extras === false &&
      Number.isSafeInteger(q.expiresAt) &&
      q.expiresAt > now + 15000 &&
      same(q.items, [item]),
    "Check delivery, stock, exact variant or quote expiry.",
  );
  const { purchasePaise, shippingPaise, totalPaise } = q;
  check(
    int(purchasePaise, 1) &&
      purchasePaise === unitPaise * item.quantity &&
      int(shippingPaise) &&
      int(totalPaise, 1) &&
      totalPaise === purchasePaise + shippingPaise,
    "Check supplier amount and fees.",
  );
  check(
    totalPaise <= policy.perOrderPaise &&
      shippingPaise <= policy.maxShippingPaise,
    "Order or shipping limit exceeded.",
  );
  check(
    revenue - totalPaise - policy.expensesPaise >= policy.minContributionPaise,
    "Minimum contribution would be missed.",
  );
  return {
    purchasePaise,
    shippingPaise,
    totalPaise,
    expensesPaise: policy.expensesPaise,
  };
}
function receipt(attempt, r) {
  check(
    r?.reference === attempt.reference &&
      r.status === "accepted" &&
      r.paymentStatus === "paid" &&
      r.currency === "INR" &&
      r.totalPaise === attempt.totalPaise &&
      (r.payment === undefined || r.payment === "business-prepaid") &&
      (r.deliveryMethod === undefined || r.deliveryMethod === "standard") &&
      (r.collectOnDelivery === undefined || r.collectOnDelivery === false) &&
      (r.duePaise === undefined || r.duePaise === 0) &&
      (r.subscription === undefined || r.subscription === false) &&
      (r.extras === undefined || r.extras === false) &&
      (r.purchasePaise === undefined || r.purchasePaise === attempt.purchasePaise) &&
      (r.shippingPaise === undefined || r.shippingPaise === attempt.shippingPaise) &&
      same(r.items, [attempt.item]) &&
      typeof r.supplierOrderNumber === "string" &&
      /^[A-Za-z0-9_-]{1,120}$/.test(r.supplierOrderNumber),
    "Check supplier confirmation.",
  );
  const info = {
    supplierOrderNumber: r.supplierOrderNumber,
    paymentStatus: r.paymentStatus,
  };
  if (
    typeof r.expectedDeliveryDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(r.expectedDeliveryDate) &&
    Number.isFinite(Date.parse(r.expectedDeliveryDate)) &&
    new Date(r.expectedDeliveryDate)
      .toISOString()
      .startsWith(r.expectedDeliveryDate)
  )
    info.expectedDeliveryDate = r.expectedDeliveryDate;
  return info;
}
const day = (time = Date.now()) =>
  new Date(time + 19800000).toISOString().slice(0, 10);
const key = (order, index) =>
  "gd_" +
  crypto
    .createHash("sha256")
    .update(String(order) + "/" + index)
    .digest("hex");
module.exports = {
  check,
  limits,
  eligible,
  prepare,
  validateQuote,
  receipt,
  day,
  key,
  verifiedOrder,
};
