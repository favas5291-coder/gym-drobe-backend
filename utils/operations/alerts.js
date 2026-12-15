"use strict";

const { randomUUID, createHash } = require("node:crypto");
const { Alert, Lease } = require("../../models/Operations");
const User = require("../../models/User");
const { Line, Monitor } = require("../../models/ManualFulfilment");
const { Connection, Operator } = require("../../models/PartnerImport");
const { Attempt, Control, Policy } = require("../../models/Purchasing");
const Ticket = require("../../models/SupportTicket");
const { liveEnabled } = require("../purchasing/adapter");
const { sendEmail } = require("../sendEmail");

const minute = 60000;
const labels = {
  urgent: "Urgent fulfilment lines",
  review: "Supplier purchases needing review",
  uncertain: "Unconfirmed purchases (do not reorder)",
  integrations: "Catalogue connections with errors",
  workers: "Worker checks overdue or failing",
  support: "Open cases requiring review",
  payments: "Payment checks needing review",
};
const hash = (value) => createHash("sha256").update(value).digest("hex");
const rows = (Model, query, select = "_id") =>
  Model.find(query)
    .select(select)
    .sort({ _id: -1 })
    .limit(101)
    .maxTimeMS(4000)
    .lean();
const exists = (Model, query) => Model.exists(query).maxTimeMS(4000);

function failures(data, now, warmed) {
  const failed = [];
  function check(role, enabled, signal, threshold, error, recovered) {
    if (
      enabled &&
      ((error && (!recovered || error > recovered)) ||
        (signal ? now - signal > threshold * minute : warmed))
    )
      failed.push(role);
  }
  const { finance, operators, control, purchasing, monitor, pending } = data;
  for (const role of ["inventory", "pricing"]) {
    const op = operators.find((o) => o._id === role);
    check(role, data[role], op?.heartbeat, 3, op?.errorAt, op?.recoveredAt);
  }
  check(
    "finance",
    true,
    finance?.heartbeat,
    7,
    finance?.errorAt,
    finance?.lastWork,
  );
  check("purchasing", purchasing && !control?.paused, control?.lastCheck, 5);
  check("fulfilment", pending, monitor?.lastCheck, 10);
  return failed;
}

async function collect(now) {
  const enabled = { paused: { $ne: true }, interval: { $gt: 0 } };
  const [
    lines,
    review,
    uncertain,
    integrations,
    support,
    inventory,
    pricing,
    operators,
    finance,
    control,
    purchasing,
    monitor,
    pending,
  ] = await Promise.all([
    rows(Line, { urgent: true }, "_id alerts"),
    rows(Attempt, { status: "review" }),
    rows(Attempt, { status: "uncertain" }),
    rows(Connection, {
      $or: [{ lastError: { $gt: "" } }, { failures: { $gt: 0 } }],
    }),
    rows(Ticket, { status: "open", priority: "review" }),
    exists(Connection, { ...enabled, syncStock: true }),
    exists(Connection, { ...enabled, syncPrice: true }),
    rows(
      Operator,
      { _id: { $in: ["inventory", "pricing"] } },
      "heartbeat errorAt recoveredAt",
    ),
    Lease.findById("finance").maxTimeMS(4000).lean(),
    Control.findById("global")
      .select("paused lastCheck")
      .maxTimeMS(4000)
      .lean(),
    liveEnabled() && exists(Policy, { enabled: true }),
    Monitor.findById("manual-purchase")
      .select("lastCheck")
      .maxTimeMS(4000)
      .lean(),
    exists(Line, { pending: true }),
  ]);
  const ids = (list) => list.map((row) => String(row._id));
  // A new stock, price or loss warning on an already urgent line is significant.
  return {
    urgent: lines.map((line) =>
      (line.alerts?.length ? line.alerts : ["urgent"]).map(
        (reason) => String(line._id) + ":" + reason,
      ),
    ),
    review: ids(review),
    uncertain: ids(uncertain),
    integrations: ids(integrations),
    support: ids(support),
    payments: require("../paymentHealth").activeAlerts(),
    workers: failures(
      {
        inventory,
        pricing,
        operators,
        finance,
        control,
        purchasing,
        monitor,
        pending,
      },
      +now,
      process.uptime() > 180,
    ),
  };
}

async function notify({
  email = process.env.GYMDROBE_OPERATIONS_ALERT_EMAIL,
  now = new Date(),
  store = Alert,
  admin = (query) => exists(User, query),
  read = collect,
  send = sendEmail,
} = {}) {
  if (!email) return false;
  if (
    typeof email !== "string" ||
    email.length > 150 ||
    !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email) ||
    /\s/.test(email)
  )
    throw Error("Invalid operations mailbox");
  const to = email.toLowerCase(),
    token = randomUUID(),
    _id = hash(to);
  let state;
  try {
    state = await store
      .findOneAndUpdate(
        { _id, until: { $lte: now } },
        { $set: { token, until: new Date(+now + 120000) } },
        { upsert: true, returnDocument: "after" },
      )
      .lean();
  } catch (err) {
    if (err.code === 11000) return false;
    throw err;
  }
  const update = async (fields) =>
    (await store.updateOne({ _id, token }, { $set: fields })).matchedCount ===
    1;
  try {
    if (!(await admin({ email: to, role: "admin", isActive: true })))
      throw Error("Admin mailbox required");
    const groups = await read(now),
      keys = [],
      counts = [];
    for (const [name, label] of Object.entries(labels)) {
      const items = groups[name] || [];
      if (items.length)
        counts.push(
          label + " — " + (items.length > 100 ? "100+" : items.length),
        );
      for (const item of items.flat()) keys.push(hash(name + ":" + item));
    }
    const known = new Set(state.active || []);
    const retained = keys.filter((key) => known.has(key));
    if (
      retained.length === keys.length ||
      (state.lastAttempt && now - state.lastAttempt < 5 * minute)
    ) {
      if (retained.length !== known.size) await update({ active: retained });
      return false;
    }
    // Fence the sender before contacting Gmail. Never retry an ambiguous send
    // automatically, even if the runner crashes before recording the outcome.
    if (!(await update({ active: keys, lastAttempt: now }))) return false;
    try {
      await send({
        to,
        subject: "GymDrobe operations need review",
        text: [
          "Current alerts",
          ...counts,
          "",
          "Review in the admin dashboard",
          "https://www.gymdrobe.com/admin/operations",
          ...(groups.payments?.length ? ["https://www.gymdrobe.com/admin#payment-health"] : []),
          "https://www.gymdrobe.com/admin/manual-fulfilment",
        ].join("\n"),
      });
    } catch (error) {
      // Known rejection before delivery can safely be retried after cooldown.
      const rejected =
        error?.definite === true ||
        ["EMAIL_AUTH_FAILED", "EMAIL_NOT_CONFIGURED"].includes(error?.code);
      await update({
        lastError: now,
        ...(rejected ? { active: retained } : {}),
      });
      throw Error("Operations alert delivery unconfirmed");
    }
    await update({ lastSent: now });
    return true;
  } finally {
    await update({ until: new Date(+now + 50000) });
  }
}

function start() {
  if (!process.env.GYMDROBE_OPERATIONS_ALERT_EMAIL) return async () => {};
  let stopped = false,
    timer,
    work;
  function poll() {
    work = notify()
      .catch(() => console.warn("Operations alert check or delivery failed."))
      .finally(() => {
        if (!stopped) {
          timer = setTimeout(poll, minute);
          timer.unref();
        }
      });
  }
  poll();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await work;
  };
}

module.exports = { start, notify, failures, collect };
