"use strict";

const { returnPolicyIssue } = require("./returnPolicy");

const state = (value) => String(value || "unconfirmed").replace(/-/g, " ");
const review = "A support specialist needs to review this request.";
const priority = (text) =>
  /\b(chargeback|unauthori[sz]ed|fraud|scam|disput\w*|unrecogni[sz]ed|unclear|legal|police|lawyer|consumer court|double charge|paid twice|charged twice|damag\w*|incorrect|wrong|broken|faulty|missing|never arrived|not received|not delivered|didn.t arrive|defect\w*|stolen|allerg\w*|pregnan\w*|medical|dosage|side effects?|medication|supplements?|creatine|whey|pre.workout|breastfeed\w*|health|injury)\b/i.test(
    text,
  );

function answer({
  subject,
  category,
  message,
  order,
  product,
  purchasing = false,
}) {
  const text = subject + " " + message;
  const manual = (reply = review) => ({ priority: "review", reply });
  if (priority(text)) {
    if (
      /allerg|pregnan|medical|dosage|side effect|medication|supplement|creatine|whey|pre.workout|breastfeed|health|injury/i.test(
        text,
      )
    )
      return manual(
        "Please check product safety with a qualified healthcare professional. " +
          review,
      );
    return manual(
      review +
        " Please keep any receipts or photos of the problem. Never share passwords or payment codes.",
    );
  }
  if (
    !order &&
    (/refund|charged|payment|debit|money back/i.test(text) ||
      category === "Payment question")
  )
    return manual(
      "Please add your GymDrobe order number so support can check the payment. Never share passwords or payment codes.",
    );
  if (
    order?.refund?.status === "manual-required" ||
    (/cancel/i.test(text) && purchasing)
  )
    return manual(
      "We need to check fulfilment and payment records before confirming your options. This message does not change your order.",
    );
  if (/cancel/i.test(text)) {
    if (order?.status === "cancelled")
      return {
        reply:
          "Cancellation is recorded. Check Payment details on your order for any refund updates.",
      };
    if (order && !["confirmed", "processing"].includes(order.status))
      return manual(
        "Online cancellation is unavailable at this stage. " + review,
      );
    return {
      reply:
        "Open My orders, select the order and choose Cancel order if available. Check the details before confirming. Sending a message does not cancel the order.",
    };
  }
  if (order && /refund|money back/i.test(text)) {
    const status = order.refund?.status;
    if (!status || ["not-requested", "not-applicable"].includes(status))
      return manual("No refund is recorded on this order. " + review);
    return manual(
      "Your recorded refund status is " +
        state(status) +
        ". Open Payment details for the latest record. Support can check any discrepancy.",
    );
  }
  if (
    /return|exchange|pickup/i.test(text) ||
    category === "Return or exchange"
  ) {
    if (
      order?.returnRequest?.status &&
      order.returnRequest.status !== "not-requested"
    )
      return {
        reply:
          "Your " +
          state(order.returnRequest.type) +
          " request is " +
          state(order.returnRequest.status) +
          ". Open the order for any inspection and refund updates. Pickup requires a separate confirmation.",
      };
    if (order?.status === "delivered" && order.delivery?.deliveredAt) {
      const type = /exchange/i.test(text) ? "exchange" : "return";
      const eligible = order.items.filter(
        (item) =>
          !returnPolicyIssue(item, type, +new Date(order.delivery.deliveredAt)),
      );
      if (!eligible.length)
        return manual(
          "We need to check the " +
            type +
            " window and your purchased terms. Please describe the issue, especially if you received a damaged or incorrect item.",
        );
      return {
        reply:
          "The saved " +
          type +
          " policy allows a request for " +
          eligible.length +
          " of " +
          order.items.length +
          " order items. Open the delivered order to select items and submit your request. Approval and pickup are separate steps.",
      };
    }
    return {
      reply:
        "Open a delivered order under My orders to see return and exchange options. Select eligible items and the reason, then submit the request for review.",
    };
  }
  if (
    order &&
    (/payment|paid|debit|charged|razorpay/i.test(text) ||
      category === "Payment question")
  ) {
    return manual(
      "Your order shows payment as " +
        state(order.payment?.status) +
        ". If you see an unexpected debit, avoid paying again while support investigates.",
    );
  }
  if (
    order &&
    (/where|delivery|deliver|courier|track|shipping|dispatch|shipment|status|arrive/i.test(
      text,
    ) ||
      category === "Delivery")
  ) {
    const parcels = [
      ...(order.directShipments || []),
      ...(order.supplierShipments || []),
    ];
    const status = "Order status is " + state(order.status) + ". ";
    const exception = parcels.some((s) =>
      [
        "delayed",
        "attempt-failed",
        "delivery-failed",
        "returned-to-origin",
      ].includes(s.status),
    );
    if (
      exception ||
      (order.tracking?.exception?.type &&
        order.tracking.exception.type !== "none")
    )
      return manual(
        status +
          "There is a delivery notice. Open Track order to check the details. " +
          review,
      );
    const eta =
      parcels.length === 1
        ? parcels[0].expectedDelivery
        : !parcels.length
          ? order.tracking?.estimatedDelivery
          : null;
    const estimate =
      eta &&
      new Date(eta) > Date.now() &&
      !["cancelled", "delivered"].includes(order.status)
        ? "Recorded delivery estimate is " +
          new Date(eta).toLocaleDateString("en-IN", {
            day: "numeric",
            month: "long",
            year: "numeric",
            timeZone: "Asia/Kolkata",
          }) +
          ". "
        : "";
    return {
      reply:
        status +
        estimate +
        (parcels.length
          ? "Shipment updates include " +
            [...new Set(parcels.map((s) => state(s.status)))].join(", ") +
            ". "
          : "") +
        "Open Track order under My orders for recorded courier details and any confirmed delivery estimate.",
    };
  }
  if (product) {
    const options = (key, label) =>
      product[key]?.length
        ? label + " include " + product[key].slice(0, 10).join(", ") + ". "
        : "";
    const status = product.catalogueOnly
      ? "Ordering is currently unavailable. "
      : product.stockStatus === "out-of-stock"
        ? "The listing currently shows out of stock. "
        : "";
    const material =
      product.material && typeof product.material === "string"
        ? "Listed material is " + product.material + ". "
        : "";
    return {
      reply:
        status +
        material +
        options("sizes", "Listed sizes") +
        options("colors", "Listed colours") +
        "Check the size guide when available and select your exact colour and size on the product page to verify availability.",
    };
  }
  return {
    reply:
      "Your message is in the support inbox. For help with a specific order, include its order number in your request. Never share passwords or payment codes.",
  };
}

// Read inside the same account scope used by the existing ticket endpoint.
async function assistance(input, order) {
  const { isObjectIdOrHexString } = require("mongoose");
  const { visible } = require("./partner/storeVisibility");
  let product;
  if (input.productId && isObjectIdOrHexString(input.productId)) {
    product = await require("../models/Product")
      .findOne({
        _id: input.productId,
        ...visible,
      })
      .select("sizes colors material catalogueOnly stockStatus")
      .lean();
  }
  const purchasing =
    order &&
    /cancel/i.test(input.subject + " " + input.message) &&
    (await hasPurchase(order));
  return answer({ ...input, order, product, purchasing });
}

async function hasPurchase(order, session = null) {
  if (order.directShipments?.length) return true;
  const line = await require("../models/ManualFulfilment")
    .Line.exists({
      order: order._id,
      purchasedAt: { $ne: null },
    })
    .session(session);
  if (line) return true;
  return Boolean(
    await require("../models/Purchasing")
      .Attempt.exists({
        order: order._id,
        status: { $in: ["submitted", "uncertain", "purchased"] },
      })
      .session(session),
  );
}

module.exports = { answer, assistance, priority, hasPurchase };
