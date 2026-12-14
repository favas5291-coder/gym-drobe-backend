"use strict";

const { createHmac, createHash, timingSafeEqual } = require("node:crypto");
const milestones = ["shipped", "in-transit", "out-for-delivery", "delivered"];
const exceptions = [
  "delayed",
  "attempt-failed",
  "delivery-failed",
  "returned-to-origin",
];
const returns = ["return-collected", "return-in-transit", "return-received"];
const states = [...milestones, ...exceptions, ...returns];
const deny = (code = 400) => {
  throw Object.assign(Error("Invalid delivery event"), { courierStatus: code });
};
const ref = (value) =>
  typeof value === "string" &&
  /^[A-Za-z0-9_-][A-Za-z0-9._:/-]{0,119}$/.test(value);
const validTime = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

// HMAC over the exact payload string, independent of JSON parser whitespace.
// Each high-entropy secret is restricted to a single supplier connection.
function verify(
  { connection, sentAt, payload, signature } = {},
  keys,
  now = Date.now(),
) {
  if (
    !keys ||
    typeof connection !== "string" ||
    !/^[a-f0-9]{24}$/.test(connection)
  )
    deny(401);
  const secret = keys[connection];
  if (
    typeof secret !== "string" ||
    Buffer.byteLength(secret) < 32 ||
    !Number.isSafeInteger(sentAt) ||
    Math.abs(now - sentAt) > 300000 ||
    typeof payload !== "string" ||
    payload.length > 4096 ||
    typeof signature !== "string" ||
    !/^[0-9a-f]{64}$/.test(signature)
  )
    deny(401);
  const mac = createHmac("sha256", secret)
    .update(connection + "." + sentAt + "." + payload)
    .digest();
  if (!timingSafeEqual(mac, Buffer.from(signature, "hex"))) deny(401);

  let event;
  try {
    event = JSON.parse(payload);
  } catch {
    deny();
  }
  if (
    !event ||
    !ref(event.id) ||
    !ref(event.supplierOrderNumber) ||
    (event.reference === undefined
      ? !ref(event.orderNumber) ||
        !Number.isSafeInteger(event.index) ||
        event.index < 0
      : !ref(event.reference)) ||
    !states.includes(event.status) ||
    !validTime(event.occurredAt) ||
    Date.parse(event.occurredAt) > now ||
    (event.expectedDelivery !== undefined &&
      !validTime(event.expectedDelivery)) ||
    !ref(event.trackingNumber) ||
    typeof event.carrier !== "string" ||
    !/^[a-z0-9][a-z0-9 .&'-]{0,79}$/i.test(event.carrier)
  )
    deny();
  const digest = createHash("sha256")
    .update(connection + "." + event.id)
    .digest("hex");
  return { ...event, connection, digest };
}

function project(order, line, event) {
  const item = order.items[event.index];
  if (
    !line?.purchasedAt ||
    !item?.sourcing?.manualRetail ||
    item.marketplace ||
    String(item.sourcing.connection) !== event.connection ||
    line.supplierOrderNumber !== event.supplierOrderNumber ||
    order.orderNumber !== event.orderNumber ||
    line.index !== event.index ||
    String(line.order) !== String(order._id)
  )
    deny(404);
  const isReturn = returns.includes(event.status);
  const date = new Date(event.occurredAt);
  if (
    date < new Date(line.purchasedAt) ||
    order.payment?.status !== "paid" ||
    order.payment.amountDue !== 0 ||
    order.status === "cancelled" ||
    order.status === "payment-pending" ||
    order.cancellation?.status === "cancelled" ||
    order.marketplaceResolutions?.length ||
    (!(isReturn && order.refund?.status === "pending") &&
      !["not-requested", "not-applicable"].includes(
        order.refund?.status || "not-requested",
      ))
  )
    deny(409);
  if (
    isReturn &&
    (order.status !== "delivered" ||
      order.returnRequest?.status !== "approved" ||
      (order.returnRequest.approvedAt &&
        date < new Date(order.returnRequest.approvedAt)) ||
      !order.returnRequest.items?.some((i) => i.index === event.index))
  )
    deny(409);
  const key = (isReturn ? "return-" : "delivery-") + event.index;
  const shipments = [...(order.directShipments || [])];
  const previous = shipments.find((s) => s.key === key);
  const steps = isReturn ? returns : milestones;
  const incoming = steps.indexOf(event.status);
  if (
    previous &&
    (previous.trackingNumber !== event.trackingNumber ||
      previous.carrier !== event.carrier ||
      date <= new Date(previous.updatedAt) ||
      ["delivered", "returned-to-origin", "return-received"].includes(
        previous.status,
      ) ||
      (incoming >= 0 && incoming < steps.indexOf(previous.status)))
  )
    deny(409);
  if (
    !isReturn &&
    ([
      "Cancelled",
      "Refunded",
      "Delivered",
      "Return requested",
      "Cancellation requested",
    ].includes(line.status) ||
      order.status === "delivered" ||
      (line.courier && line.courier !== event.carrier) ||
      (line.trackingNumber && line.trackingNumber !== event.trackingNumber))
  )
    deny(409);

  const shipment = {
    key,
    itemIndices: [event.index],
    status: event.status,
    carrier: event.carrier,
    trackingNumber: event.trackingNumber,
    updatedAt: date,
    ...(event.expectedDelivery
      ? { expectedDelivery: new Date(event.expectedDelivery) }
      : previous?.expectedDelivery
        ? { expectedDelivery: previous.expectedDelivery }
        : {}),
    ...(event.status === "delivered" ? { deliveredAt: date } : {}),
  };
  if (previous) shipments[shipments.indexOf(previous)] = shipment;
  else shipments.push(shipment);
  const changes = { directShipments: shipments };
  // A return event records physical movement only. Inspections and refunds
  // remain separate authorised actions.
  if (isReturn) return { changes };

  const outgoing = shipments.filter((s) => s.key.startsWith("delivery-"));
  const complete =
    outgoing.length === order.items.length &&
    order.items.every((_, i) =>
      outgoing.some((s) => s.key === "delivery-" + i),
    );
  if (complete && outgoing.every((s) => s.status === "delivered")) {
    changes.status = "delivered";
    changes["delivery.deliveredAt"] = new Date(
      Math.max(...outgoing.map((s) => +new Date(s.deliveredAt))),
    );
  } else if (
    complete &&
    outgoing.every((s) => ["delivered", "out-for-delivery"].includes(s.status))
  ) {
    changes.status = "out-for-delivery";
  } else if (
    complete &&
    ["confirmed", "processing"].includes(order.status) &&
    outgoing.every((s) => milestones.includes(s.status))
  ) {
    changes.status = "shipped";
  } else if (order.status === "confirmed") changes.status = "processing";
  if (changes.status) changes["delivery.status"] = changes.status;
  if (order.items.length === 1) {
    changes["tracking.trackingNumber"] = shipment.trackingNumber;
    changes["tracking.carrier"] = shipment.carrier;
    if (shipment.expectedDelivery)
      changes["tracking.estimatedDelivery"] = shipment.expectedDelivery;
  }
  const problem = exceptions.includes(event.status);
  const lineChanges = {
    status: problem
      ? "Delivery issue"
      : event.status === "delivered"
        ? "Delivered"
        : event.status === "out-for-delivery"
          ? "Out for delivery"
          : "Shipped",
    courier: shipment.carrier,
    trackingNumber: shipment.trackingNumber,
    open: event.status !== "delivered",
    pending: false,
    urgent: problem,
    alerts: problem ? ["Check the latest delivery exception."] : [],
  };
  // Only a confirmed dispatch event establishes an actual dispatch date.
  if (event.status === "shipped" && !line.dispatchDate)
    lineChanges.dispatchDate = new Date(+date + 19800000)
      .toISOString()
      .slice(0, 10);
  if (shipment.expectedDelivery)
    lineChanges.expectedDeliveryDate = new Date(
      +shipment.expectedDelivery + 19800000,
    )
      .toISOString()
      .slice(0, 10);
  return { changes, lineChanges };
}
module.exports = { verify, project };
