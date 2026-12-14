"use strict";

const { Connection, Job } = require("../../models/PartnerImport");
const { Lease } = require("../../models/Operations");
const { Control, Policy, Attempt } = require("../../models/Purchasing");
const DeliveryEvent = require("../../models/DeliveryEvent");
const Ticket = require("../../models/SupportTicket");
const { overview } = require("../partner/operators");
const { liveEnabled } = require("../purchasing/adapter");

const deliveryConfigured = () => {
  try {
    const entries = Object.entries(
      JSON.parse(process.env.GYMDROBE_DELIVERY_KEYS || "{}"),
    );
    return entries.some(
      ([id, key]) =>
        /^[a-f0-9]{24}$/.test(id) &&
        typeof key === "string" &&
        Buffer.byteLength(key) >= 32,
    );
  } catch {
    return false;
  }
};

const recent = (time, now, ms = 90000) =>
  time && +time <= now && now - time < ms;
function roles(data, now) {
  const {
    catalogue,
    brands,
    pending,
    latest,
    alerts,
    enabled,
    control,
    purchase,
    delivery,
    ticket,
    cases,
    finance,
    deliveryEnabled,
    purchasingEnabled,
  } = data;
  const inv = catalogue.inventory,
    price = catalogue.pricing;
  const role = (id, name, status, detail, heartbeat, lastWork) => ({
    id,
    name,
    status,
    detail,
    heartbeat: heartbeat || null,
    lastWork: lastWork || null,
  });
  const stage = (id, name, runner, detail) => {
    let status = "Waiting";
    if (!brands) status = "Not configured";
    else if (!recent(runner.heartbeat, now)) status = "No recent signal";
    else if (pending && recent(latest?.updatedAt, now, 300000))
      status = "Processing";
    else if (pending) status = "Delayed";
    else if (
      latest?.failed ||
      latest?.discoverySkipped ||
      ["failed", "partial", "connection-required"].includes(latest?.status)
    )
      status = "Needs review";
    return role(id, name, status, detail, runner.heartbeat, latest?.updatedAt);
  };
  const ops = (id, name, val) =>
    role(
      id,
      name,
      val.status,
      val.brands + " enabled · " + val.delayed + " delayed",
      val.heartbeat,
      val.lastWork,
    );
  const purchaseStatus = !purchasingEnabled
    ? "Off"
    : control?.paused
      ? "Paused"
      : !enabled
        ? "Not configured"
        : !recent(control?.lastCheck, now, 300000)
          ? "No recent signal"
          : alerts
            ? "Needs review"
            : "Active";
  const financeStatus = !recent(finance?.heartbeat, now, 420000)
    ? "No recent signal"
    : finance.errorAt &&
        (!finance.lastWork || finance.errorAt > finance.lastWork)
      ? "Retrying"
      : recent(finance.lastWork, now, 420000)
        ? "Active"
        : "Checking";
  return [
    stage(
      "research",
      "Brand research",
      inv,
      pending +
        " open catalogue checks. Discovery shares the inventory worker.",
    ),
    stage(
      "listing",
      "Product listing",
      price,
      latest
        ? (latest.discovered || 0) +
            " products read · " +
            (latest.discoverySkipped || 0) +
            " skipped and " +
            (latest.failed || 0) +
            " failed on the latest job."
        : "No catalogue jobs recorded.",
    ),
    ops("pricing", "Pricing", price),
    ops("inventory", "Inventory", inv),
    role(
      "purchasing",
      "Supplier purchasing",
      purchaseStatus,
      enabled + " policies enabled · " + alerts + " purchases to review",
      control?.lastCheck,
      purchase?.updatedAt,
    ),
    role(
      "delivery",
      "Delivery tracking",
      deliveryEnabled ? "Waiting" : "Not configured",
      deliveryEnabled
        ? "Listens for signed shipment updates."
        : "Manual tracking is available.",
      null,
      delivery?.receivedAt,
    ),
    role(
      "support",
      "Customer support",
      cases ? "Needs review" : "Waiting",
      "On demand · " + cases + " open escalations",
      null,
      ticket?.updatedAt,
    ),
    role(
      "finance",
      "Finance",
      financeStatus,
      "Reconciles collections, refunds and recorded costs for non-test orders.",
      finance?.heartbeat,
      finance?.lastWork,
    ),
  ];
}

async function health(now = Date.now()) {
  const [
    catalogue,
    brands,
    pending,
    latest,
    alerts,
    enabled,
    control,
    purchase,
    delivery,
    ticket,
    cases,
    finance,
  ] = await Promise.all([
    overview(+now),
    Connection.countDocuments(),
    Job.countDocuments({ active: true }),
    Job.findOne()
      .sort({ updatedAt: -1 })
      .select("discovered failed discoverySkipped updatedAt status")
      .lean(),
    Attempt.countDocuments({ status: { $in: ["uncertain", "review"] } }),
    Policy.countDocuments({ enabled: true }),
    Control.findById("global").select("paused lastCheck").lean(),
    Attempt.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
    DeliveryEvent.findOne()
      .sort({ receivedAt: -1 })
      .select("receivedAt")
      .lean(),
    Ticket.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
    Ticket.countDocuments({ status: "open", priority: "review" }),
    Lease.findById("finance").lean(),
  ]);
  return {
    roles: roles(
      {
        catalogue,
        brands,
        pending,
        latest,
        alerts,
        enabled,
        control,
        purchase,
        delivery,
        ticket,
        cases,
        finance,
        deliveryEnabled: deliveryConfigured(),
        purchasingEnabled: liveEnabled(),
      },
      +now,
    ),
    counts: {
      brands,
      products: 0,
      variants: 0,
      purchasable: 0,
      visible: 0,
      missingMRP: 0,
      restocked: 0,
      ...catalogue.counts,
    },
  };
}

module.exports = { health, roles };
