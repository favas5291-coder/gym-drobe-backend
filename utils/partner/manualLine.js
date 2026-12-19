"use strict";
const { orderLink } = require("./orderLink");
const { shopifyId } = require("./mrp");
const { contributionPaise, hundredths, restrictedPrice } = require("./pricing");
const { active } = require("./offers");
const { normalizeCourierUrl } = require("../trackingUpdates");

const waiting = "Awaiting purchase";
const purchased = "Purchased";
const awaitingReceipt = "Awaiting supplier receipt";
const before = [waiting, "Supplier stock issue", "Supplier price changed"];
const dispatch = "Awaiting dispatch";
const transit = "Out for delivery";
const shipped = "Shipped";
const delivered = "Delivered";
const problem = "Delivery issue";
const stop = "Cancellation requested";
const done = new Set([delivered, "Refunded", "Cancelled"]);
const options = {
  [purchased]: [dispatch, shipped, problem, stop],
  [dispatch]: [shipped, problem, stop],
  [shipped]: [transit, delivered, problem],
  [transit]: [delivered, problem],
  [problem]: [dispatch, shipped, transit, delivered, stop],
  [delivered]: ["Return requested"],
  "Return requested": [],
  [stop]: [],
};

function manualItem(item) {
  return Boolean(
    item?.sourcing?.manualRetail &&
    item.sourcing.partnerListing &&
    !item.marketplace,
  );
}

// Payment, cancellation and refund state is authoritative in the order system.
// An operator cannot mark a refund paid or request a gateway action here.
function currentStatus(order, line) {
  if (
    order.payment?.status === "refunded" ||
    order.refund?.status === "refunded"
  )
    return "Refunded";
  if (
    ["pending", "manual-required"].includes(order.refund?.status) ||
    order.payment?.status === "partially-refunded"
  )
    return "Refund pending";
  if (
    order.status === "cancelled" ||
    order.cancellation?.status === "cancelled"
  )
    return "Cancelled";
  if (
    order.returnRequest?.status === "requested" ||
    order.returnRequest?.status === "approved"
  )
    return "Return requested";
  if (
    order.payment?.status !== "paid" ||
    order.payment?.amountDue > 0 ||
    order.status === "payment-pending"
  )
    return "Check payment";
  if (order.status === "delivered" && line.status !== "Return requested")
    return delivered;
  if (
    !line.purchasedAt &&
    ["shipped", "out-for-delivery"].includes(order.status)
  )
    return "Check dispatch";
  return line.status;
}
function automationLocked(line) {
  return ["Automatic purchasing", "Purchase reconciliation"].includes(
    line.status,
  );
}
function allowed(order, line) {
  if (automationLocked(line)) return [];
  if (
    currentStatus(order, line) !== line.status ||
    order.payment?.status !== "paid"
  )
    return [];
  if (line.status === awaitingReceipt) return [purchased];
  return before.includes(line.status)
    ? [...before, purchased, stop, awaitingReceipt]
    : [line.status, ...(options[line.status] || [])];
}
const invalid = (message, status = 400) =>
  Object.assign(Error(message), { status, manualInput: true });
function edits(order, line, body, now = new Date()) {
  if (
    !body ||
    !Number.isSafeInteger(body.version) ||
    body.version !== line.version
  )
    throw invalid("This item has changed. Refresh the order first.", 409);
  if (!allowed(order, line).includes(body.status))
    throw invalid("Review the order and payment status first.", 409);
  const changes = { status: body.status };
  for (const [name, max] of [
    ["supplierOrderNumber", 120],
    ["courier", 120],
    ["trackingNumber", 140],
    ["trackingUrl", 2000],
    ["dispatchDate", 10],
    ["expectedDeliveryDate", 10],
  ]) {
    if (body[name] == null) continue;
    const text = body[name];
    if (
      typeof text !== "string" ||
      text.length > max ||
      /[\x00-\x1f\x7f]/.test(text)
    )
      throw invalid("Enter valid supplier and courier details.");
    changes[name] = text.trim();
    if (name === "trackingUrl") {
      try {
        changes[name] = normalizeCourierUrl(text);
      } catch {
        throw invalid("Use a public HTTPS courier link.");
      }
    }
    if (
      name.endsWith("Date") &&
      text &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(text) ||
        !Number.isFinite(Date.parse(text)) ||
        new Date(text).toISOString().slice(0, 10) !== text)
    )
      throw invalid("Enter a valid calendar date.");
  }
  for (const [field, key] of Object.entries({
    purchaseAmount: "purchasePaise",
    shippingCost: "shippingPaise",
    expenses: "expensesPaise",
  })) {
    if (body[field] == null || body[field] === "") continue;
    try {
      changes[key] = hundredths(body[field], field, 1e10);
    } catch {
      throw invalid(
        "Enter non-negative rupee amounts with at most two decimal places.",
      );
    }
  }
  if (body.status === purchased && !line.purchasedAt) changes.purchasedAt = now;
  const next = { ...line, ...changes };
  if (next.purchasedAt && (!next.supplierOrderNumber || !next.purchasePaise))
    throw invalid(
      "Record the supplier order number and the amount paid for this line.",
    );
  if (
    [shipped, transit, delivered].includes(next.status) &&
    !(next.trackingNumber && next.dispatchDate && next.courier)
  )
    throw invalid("Enter the courier, tracking number and dispatch date.");
  if (
    next.dispatchDate &&
    next.expectedDeliveryDate &&
    next.dispatchDate > next.expectedDeliveryDate
  )
    throw invalid("Expected delivery cannot be before dispatch.");
  return changes;
}

const paise = (value) => (value == null ? null : Math.round(value * 100));
const inr = (value) => (Number.isSafeInteger(value) ? value / 100 : null);

// Largest-remainder allocation would need a tie-breaker. Cumulative integer
// division by original order position preserves every paise across brands.
function revenue(order, index) {
  const amounts = order.items.map(
    (i) => i.priceAllocation?.linePaidPaise ?? paise(i.price) * i.quantity,
  );
  const shipping = paise(order.pricing?.shipping);
  const total = paise(order.pricing?.finalTotal);
  const sum = amounts.reduce((a, b) => a + b, 0);
  if (
    !Number.isSafeInteger(total) ||
    shipping == null ||
    total < shipping ||
    sum <= 0
  )
    return null;
  const start = amounts.slice(0, index).reduce((a, b) => a + b, 0);
  const end = start + amounts[index];
  const portion = (value) =>
    Number(
      (BigInt(end) * BigInt(value)) / BigInt(sum) -
        (BigInt(start) * BigInt(value)) / BigInt(sum),
    );
  return {
    selling: portion(total - shipping),
    customerShipping: portion(shipping),
  };
}
function checkSource(item, listing, connection, now) {
  const source = item.sourcing;
  const info = {
    alerts: [],
    currentPaise: null,
    sourceUrl: null,
    selectedOptionConfirmed: false,
    sourceDomain: null,
    linkSource: "unavailable",
    stock: null,
    sourceEligible: false,
    availability: "unknown",
    lastVerified: listing?.lastVerified || null,
  };
  const issue = (explanation) => {
    info.alerts.push(explanation);
    return info;
  };
  if (
    !listing ||
    !connection ||
    String(listing.product) !== String(item.product) ||
    String(connection.supplier) !== String(source.supplier) ||
    String(connection._id) !== String(source.connection) ||
    String(listing.connection) !== String(source.connection)
  )
    return issue("Check the original supplier and product match.");
  if (listing.discontinued || listing.source?.discontinued) {
    info.availability = "unavailable";
    return issue("The brand discontinued this product.");
  }
  const raw = listing.source || {};
  if (raw.variants != null && !Array.isArray(raw.variants))
    return issue("Check the original product options.");
  const matches = (raw.variants || [raw]).filter(
    (v) =>
      v &&
      (v.size || "") === (item.selectedSize || "") &&
      (v.color || "") === (item.selectedColor || "") &&
      (!source.variantId || String(v.id) === source.variantId),
  );
  if (matches.length !== 1)
    return issue("The original option changed. Check the size and colour.");
  const variant = matches[0];
  if (variant.discontinued || variant.publicationRestricted || raw.publicationRestricted ||
      (!source.sourceSku && item.sku && variant.sku && !/^GD-P-/i.test(item.sku) &&
        String(item.sku).toUpperCase() !== String(variant.sku).toUpperCase()))
    return issue("The selected option is unavailable or its SKU changed.");
  const identity = id => shopifyId(id, "ProductVariant", connection.platform);
  if (source.variantId && (raw.variants || [raw]).filter(
    (v) => v && identity(v.id) === identity(source.variantId),
  ).length !== 1) return issue("More than one listing option uses this identifier.");
  try {
    Object.assign(info, orderLink(source, listing, connection, variant, now));
  } catch {
    return issue("Check the original product link and supplier option.");
  }
  if (source.saleEnd && new Date(source.saleEnd).getTime() <= now)
    issue("The original promotion has ended.");
  if (
    listing.problem ||
    raw.fulfillmentReady === false ||
    raw.deliveryAvailable === false ||
    variant.deliveryAvailable === false
  )
    issue("Check delivery and supplier eligibility.");
  if (
    connection.paused ||
    connection.lastError ||
    listing.verificationError ||
    !Number.isFinite(+listing.lastVerified) ||
    +listing.lastVerified > now ||
    now - new Date(listing.lastVerified).getTime() > 15 * 60000
  )
    return issue("Stock or price needs a fresh check.");
  const restriction = require("./deferredStock").restriction(variant, raw);
  const stock = variant.stock;
  if (stock != null && Number.isSafeInteger(Number(stock)) && Number(stock) >= 0)
    info.stock = Number(stock);
  if (
    restriction ||
    variant.availability === false ||
    variant.availability === "out_of_stock" ||
    (stock != null && Number(stock) < item.quantity)
  )
    info.availability = "unavailable";
  else if (
    (stock != null &&
      Number.isSafeInteger(Number(stock)) &&
      Number(stock) >= item.quantity) ||
    (stock == null &&
      variant.availability === true &&
      connection.statusSales &&
      item.quantity === 1)
  )
    info.availability = "available";
  if (info.availability !== "available")
    issue(
      info.availability === "unavailable"
        ? "Insufficient stock for the ordered option."
        : "Check stock with the brand.",
    );
  try {
    if (!active(raw, variant, now) || restrictedPrice(raw, variant))
      throw Error();
    if ((variant.currency ?? raw.currency ?? connection.currency) !== "INR")
      throw Error();
    info.currentPaise =
      hundredths(
        variant.sourcePrice ?? raw.sourcePrice,
        "source selling price",
        1e10,
      ) || null;
  } catch {
    /* unknown prices stay blank */
  }
  if (info.currentPaise == null) issue("Confirm the source price.");
  info.sourceEligible = info.alerts.length === 0;
  if (info.currentPaise > source.sourceUnitPaise)
    issue("The source price increased.");
  return info;
}
function review(order, line, listing, connection, now = Date.now()) {
  const item = order.items[line.index];
  const status = currentStatus(order, line);
  const pending = !line.purchasedAt && (before.includes(status) || status === awaitingReceipt);
  const source = checkSource(item, listing, connection, now);
  const amount = revenue(order, line.index);
  const contribution = (cost) =>
    amount && cost != null
      ? contributionPaise({
          ...amount,
          purchase: cost,
          shipping: line.shippingPaise,
          gatewayCharges: 0,
          tax: 0,
          other: line.expensesPaise,
        })
      : null;
  const cost =
    source.currentPaise == null ? null : source.currentPaise * item.quantity;
  const estimated = contribution(cost);
  const actual =
    line.purchasedAt && order.payment.status === "paid"
      ? contribution(line.purchasePaise)
      : null;
  const alerts = pending ? source.alerts : [];
  if (line.status === awaitingReceipt)
    alerts.push("Check the supplier receipt before continuing. Do not order again.");
  if (line.status === "Purchase reconciliation")
    alerts.push("Supplier order unconfirmed. Do not purchase again.");
  if (
    !done.has(status) &&
    line.expectedDeliveryDate &&
    line.expectedDeliveryDate <
      new Date(Number(now) + 19800000).toISOString().slice(0, 10)
  )
    alerts.push("Expected delivery date has passed. Check the shipment.");
  if (
    pending &&
    amount &&
    cost != null &&
    (estimated ??
      amount.selling +
        amount.customerShipping -
        cost -
        (line.shippingPaise ?? 0) -
        (line.expensesPaise ?? 0)) < 0
  )
    alerts.push("Expected contribution is negative.");
  if (
    [
      "Supplier stock issue",
      "Supplier price changed",
      problem,
      stop,
      "Check payment",
      "Check dispatch",
      "Return requested",
      "Refund pending",
    ].includes(status)
  )
    alerts.push(status + ". Review this order.");
  return {
    status,
    pending,
    open: !done.has(status),
    urgent: alerts.length > 0,
    alerts,
    sourceUrl: source.sourceUrl,
    sourceEligible: source.sourceEligible,
    selectedOptionConfirmed: source.selectedOptionConfirmed,
    sourceDomain: source.sourceDomain,
    linkSource: source.linkSource,
    stock: source.stock,
    customerShipping: inr(amount?.customerShipping),
    currentPrice: inr(source.currentPaise),
    lastVerified: source.lastVerified,
    availability: source.availability,
    actualContribution: inr(actual),
    estimatedContribution: inr(estimated),
  };
}
function serialize(order, line, result) {
  const item = order.items[line.index];
  const a = order.shippingAddress || {};
  const {
    _id,
    version,
    courier,
    trackingNumber,
    trackingUrl,
    supplierOrderNumber,
    dispatchDate,
    expectedDeliveryDate,
  } = line;
  const price = item.sourcing.sourceUnitPaise;
  return {
    ...result,
    ...(automationLocked(line) ? { sourceUrl: null, pending: false } : {}),
    ...(line.status === awaitingReceipt ? { sourceUrl: null } : {}),
    id: String(_id),
    version,
    courier,
    trackingNumber,
    trackingUrl,
    supplierOrderNumber,
    dispatchDate,
    expectedDeliveryDate,
    purchaseAmount: inr(line.purchasePaise),
    shippingCost: inr(line.shippingPaise),
    expenses: inr(line.expensesPaise),
    allowedStatuses: allowed(order, line),
    orderId: order._id,
    orderNumber: order.orderNumber,
    createdAt: order.createdAt,
    orderStatus: order.status,
    purchasedAt: line.purchasedAt || null,
    productId: item.product,
    brandProductId: item.sourcing.sourceProductId || "",
    barcode: item.sourcing.sourceBarcode || "",
    mrpAtCheckout: inr(item.sourcing.checkedMrpPaise),
    mrpBasis: item.sourcing.checkedMrpMethod || "",
    sourceCheckedAt: item.sourcing.sourceCheckedAt || null,
    sku: item.sourcing.sourceSku || item.sku || "",
    sizeLabel: item.sourcing.sizeLabel || "Size",
    colorLabel: item.sourcing.colorLabel || "Colour",
    variantId: item.sourcing.variantId || "",
    name: item.name,
    brand: item.brand,
    image: item.image,
    size: item.selectedSize,
    color: item.selectedColor,
    quantity: item.quantity,
    unitPrice: item.price,
    sourcePrice: inr(price),
    markup: price > 0 ? inr((paise(item.price) - price) * item.quantity) : null,
    deliveryText: automationLocked(line) || line.status === awaitingReceipt
      ? ""
      : [
          a.fullName || a.name,
          a.addressLine,
          a.landmark,
          a.locality,
          a.city,
          a.district,
          a.state,
          a.pincode,
          a.phone,
        ]
          .filter(Boolean)
          .join("\n"),
    paymentMethod: order.payment.method,
    paymentStatus: order.payment.status,
    paid: order.payment.amountPaid,
    balance: order.payment.amountDue,
    orderTotal: order.pricing.finalTotal,
  };
}
// Do not write a live observation back into a customer's immutable order.
function liveObservation(order, line, listing, connection, raw, view) {
  const checkedAt = new Date();
  if (!raw || raw.id == null || String(raw.id) !== String(listing.externalId) ||
      raw.fulfillmentReady !== true || raw.publicationRestricted ||
      (raw.url && raw.url !== listing.canonical))
    throw invalid("Confirm supplier product identity before purchasing.", 409);
  const now = review(order, line, {...listing, source:raw, lastVerified:checkedAt}, connection);
  if (!now.sourceUrl || now.sourceUrl !== view.sourceUrl)
    throw invalid("Supplier option changed. Check the exact product before purchasing.", 409);
  return { checkedAt, currentPrice:now.currentPrice, stock:now.stock, availability:now.availability,
    changed: !now.sourceEligible || now.currentPrice !== view.sourcePrice ||
      now.currentPrice !== view.currentPrice || now.availability !== view.availability };
}
module.exports = {
  liveObservation,
  manualItem,
  invalid,
  edits,
  review,
  serialize,
  waiting,
  awaitingReceipt,
  revenue,
};
