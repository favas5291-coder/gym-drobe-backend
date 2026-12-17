"use strict";
const { isDeepStrictEqual: same } = require("node:util");
const { Line } = require("../../models/ManualFulfilment");
const { Policy, Budget, Attempt, Control } = require("../../models/Purchasing");
const { Listing } = require("../../models/PartnerImport");
const PaymentAttempt = require("../../models/PaymentAttempt");
const Order = require("../../models/Order");
const User = require("../../models/User");
const { settings, ready, transaction } = require("./policy");
const { reviewHolds, held } = require("./ownership");
const { check, day, key, prepare, validateQuote, receipt } = require("./rules");
const vendors = require("./adapter");
const { checkHistory } = require("./history");
const tracking = require("./tracking");

const waiting = "Awaiting purchase",
  locked = "Automatic purchasing",
  reconciling = "Purchase reconciliation";
const orderById = (id, session = null) =>
  Order.findById(id)
    .select("+items.sourcing +items.marketplace")
    .session(session)
    .lean();
const audit = (status) => ({ status, at: new Date() });
const active = { status: { $in: ["submitted", "uncertain"] } };
const heldMessage =
  "Supplier order unconfirmed. Reconcile before any manual action.";

async function changeLine(line, from, status, fields, session) {
  const changed = await Line.updateOne(
    { _id: line, status: { $in: from }, purchasedAt: null },
    {
      $set: { status, ...fields },
      $inc: { version: 1 },
      $push: { history: audit(status) },
    },
    { session },
  );
  check(
    changed.modifiedCount === 1,
    "Another worker or operator updated this order.",
  );
}

// A claim and a manual action compete for the very same version of ManualLine.
// A claim that never reached dispatch can safely return to manual review.
async function claim(line, connection) {
  return transaction(async (session) => {
    const order = await orderById(line.order, session);
    const policy = await Policy.findById(connection).session(session).lean();
    const control = await Control.findById("global").session(session).lean();
    if (!order || !ready(policy, control, order, line) ||
        (line.version !== 0 && !line.released)) return;
    const item = order.items[line.index];
    if (String(item?.sourcing?.connection) !== String(connection)) return;
    // A normal concurrent quote is not an anomaly. Leave other lines queued
    // while a replica is checking or submitting for this supplier. Writing
    // the policy fence serializes claims for different lines on this brand.
    const busy = await Attempt.exists({
      connection,
      status: { $in: ["checking", "stopping", "submitted"] },
    }).session(session);
    if (busy) return;
    await Policy.updateOne(
      { _id: connection },
      { $inc: { fence: 1 } },
      { session },
    );
    const changed = await Line.updateOne(
      {
        _id: line._id,
        order: order._id,
        index: line.index,
        status: waiting,
        version: line.version,
        ...(line.version ? { released: true } : {}),
        assignedTo: null,
        handoverTo: null,
        purchasedAt: null,
        supplierOrderNumber: null,
      },
      {
        $set: { status: locked, pending: false, released: false },
        $inc: { version: 1 },
        $push: { history: audit(locked) },
      },
      { session },
    );
    if (!changed.modifiedCount) return;
    const attempt = {
      _id: line._id,
      line: line._id,
      connection,
      order: order._id,
      index: line.index,
      orderNumber: order.orderNumber,
      brand: item.brand,
      reference: key(order._id, line.index),
      adapterKey: policy.adapterKey,
      claimVersion: line.version + 1,
      status: "checking",
      due: new Date(Date.now() + 120000),
      history: [audit("checking")],
    };
    if (line.released) {
      const resumed = await Attempt.updateOne(
        { _id: line._id, status: "released", reference: attempt.reference,
          submittedAt: null, purchasedAt: null },
        {
          $set: { status: "checking", due: attempt.due, adapterKey: policy.adapterKey,
            claimVersion: attempt.claimVersion },
          $push: { history: audit("checking") },
        },
        { session },
      );
      check(resumed.modifiedCount, "Check manual handover.");
    } else {
      await Attempt.create([attempt], { session });
    }
    return { attempt, policy };
  });
}
async function reviewOnly(attempt, reason) {
  await transaction(async (session) => {
    const id = attempt._id;
    const line = await Line.findById(id).session(session).lean();
    const transfer = !!line?.handoverTo;
    const status = transfer ? "manual" : "review";
    const changed = await Attempt.updateOne(
      {
        _id: id, status: transfer ? "stopping" : "checking",
        // Old callbacks cannot release a later claim of the same intent.
        claimVersion: attempt.claimVersion ?? null,
        submittedAt: null, purchasedAt: null,
      },
      {
        $set: {
          status, reason: transfer ? "Operator requested takeover." : reason,
          ...(transfer ? { claimVersion: line.version + 1 } : {}),
        },
        $push: { history: audit(status) },
        $unset: { due: 1 },
      },
      { session },
    );
    if (changed.modifiedCount)
      await changeLine(
        id, [locked], waiting,
        transfer
          ? { pending: true, urgent: false, alerts: [],
              assignedTo: line.handoverTo, handoverTo: null }
          : { pending: true, urgent: true, alerts: [reason] },
        session,
      );
  });
}
async function uncertain(id) {
  await transaction(async (session) => {
    // Repeated lookups only renew the deadline. Keep the original alert
    // and avoid appending the same event to the manual ledger indefinitely.
    const due = new Date(Date.now() + 300000);
    const renewed = await Attempt.updateOne(
      { _id: id, status: "uncertain" },
      { $set: { due } },
      { session },
    );
    if (renewed.matchedCount) return;
    const changed = await Attempt.updateOne(
      { _id: id, status: "submitted" },
      {
        $set: {
          status: "uncertain",
          reason: heldMessage,
          due,
        },
        $push: { history: { $each: [audit("uncertain")], $slice: -50 } },
      },
      { session },
    );
    if (changed.modifiedCount)
      await changeLine(
        id,
        [locked, reconciling],
        reconciling,
        { pending: false, urgent: true, alerts: [heldMessage] },
        session,
      );
  });
}
async function complete(attempt, response, adapter) {
  const confirmation = receipt(attempt, response);
  await transaction(async (session) => {
    const purchasedAt = new Date();
    const applied = await Attempt.updateOne(
      { _id: attempt._id, ...active },
      {
        $set: {
          ...confirmation,
          status: "purchased",
          purchasedAt,
          ...(adapter.tracking
            ? { trackingDue: new Date(+purchasedAt + tracking.interval) }
            : {}),
        },
        $unset: { reason: 1, due: 1 },
        $push: { history: audit("purchased") },
      },
      { session },
    );
    if (!applied.modifiedCount) return;
    // Policy overhead is a conservative estimate, never book it as a realized fee.
    const { paymentStatus, ...details } = confirmation;
    await changeLine(
      attempt.line,
      [locked, reconciling],
      "Purchased",
      {
        ...details,
        purchasedAt,
        pending: false,
        urgent: false,
        alerts: [],
        purchasePaise: attempt.purchasePaise,
        shippingPaise: attempt.shippingPaise,
      },
      session,
    );
  });
}
async function evidence(attempt, policy, session = null) {
  const {
    connection,
    adapter,
    policy: current,
    direct,
  } = await settings(attempt.connection, session);
  const order = await orderById(attempt.order, session);
  const line = await Line.findOne({
    _id: attempt.line, version: attempt.claimVersion, status: locked,
    assignedTo: null, handoverTo: null, purchasedAt: null,
  }).session(session).lean();
  const control = await Control.findById("global").session(session).lean();
  check(
    vendors.liveEnabled() &&
      direct &&
      adapter &&
      adapter.key === attempt.adapterKey &&
      order &&
      line && ready(current, control, order, line) &&
      current.generation === policy.generation,
    "Confirm purchasing authorization and direct shipping.",
  );
  const approved = await User.exists({
    _id: current.approvedBy,
    role: "admin",
    isActive: { $ne: false },
  }).session(session);
  check(
    approved,
    "Renew purchasing authorization with an active administrator.",
  );
  // The connection's policy write in reserve serializes this check across
  // replicas. A missing receipt pauses only that connection's spending.
  const unresolved = await Attempt.exists({
    connection: attempt.connection,
    _id: { $ne: attempt._id },
    ...active,
  }).session(session);
  check(
    !unresolved,
    "Reconcile the previous supplier order before further automatic spending.",
  );
  const index = attempt.index;
  const listing = await Listing.findById(
    order.items[index]?.sourcing?.partnerListing,
  )
    .session(session)
    .lean();
  const prepared = prepare(order, { index }, connection, listing);
  const paid = await PaymentAttempt.exists({
    _id: order._id,
    state: "ready",
    keyId: /^rzp_live_[a-zA-Z0-9]+$/,
    receipt: order.orderNumber,
    razorpayOrderId: order.payment.razorpayOrderId,
    amount: Math.round(order.pricing.finalTotal * 100),
    currency: "INR",
  }).session(session);
  check(paid, "Verify the original payment receipt.");

  const duplicate = await Order.exists({
    _id: { $ne: order._id },
    $or: [
      { "payment.razorpayOrderId": order.payment.razorpayOrderId },
      { "payment.razorpayPaymentId": order.payment.razorpayPaymentId },
    ],
  }).session(session);
  check(!duplicate, "Review duplicate provider payment reference.");
  check(!held(await reviewHolds([order], session), order),
    "Review the open customer issue before purchasing.");
  await checkHistory(order, session);
  return { adapter, order, data: { ...prepared, reference: attempt.reference } };
}
async function reserve(attempt, policy, input, quote) {
  return transaction(async (session) => {
    const { order, data } = await evidence(attempt, policy, session);
    check(same(data, input), "Order changed during purchasing.");
    const costs = validateQuote(data, policy, quote);
    const today = day();
    // Serialize spending across workers, risk policy changes and cancellations.
    const enabled = await Control.updateOne(
      { _id: "global", paused: false, automation: { $ne: false } },
      { $inc: { fence: 1 } },
      { session },
    );
    check(enabled.matchedCount, "Automatic purchasing paused.");
    const supplier = await Policy.updateOne(
      { _id: policy._id, generation: policy.generation, enabled: true },
      { $inc: { fence: 1 } },
      { session },
    );
    check(supplier.matchedCount, "Purchasing settings changed.");
    const authorized = await Order.updateOne(
      { _id: order._id, __v: order.__v },
      { $inc: { __v: 1 } },
      { session, timestamps: false },
    );
    check(authorized.matchedCount, "Customer order changed.");

    for (const [id, max] of [
      [today, policy.dailyPaise],
      [order._id, policy.perOrderPaise],
    ]) {
      const _id = policy._id + "/" + id;
      const budget = await Budget.findOneAndUpdate(
        { _id },
        { $inc: { spent: costs.totalPaise } },
        { returnDocument: "after", upsert: true, session },
      );
      check(budget.spent <= max, "Order or daily spending limit exceeded.");
    }
    const saved = {
      ...costs,
      item: data.item,
      submittedAt: new Date(),
      status: "submitted",
      due: new Date(Date.now() + 120000),
    };
    const updated = await Attempt.updateOne(
      { _id: attempt._id, status: "checking", claimVersion: attempt.claimVersion },
      { $set: saved, $push: { history: audit("submitted") } },
      { session },
    );
    check(updated.modifiedCount, "Another worker took ownership.");
    return { ...attempt, ...saved };
  });
}
async function purchase(line, connection) {
  const ticket = await claim(line, connection);
  if (!ticket) return;
  const { attempt, policy } = ticket;
  let submitted;
  try {
    check(vendors.liveEnabled(), "Live purchasing is off. Review manually.");
    const { data, adapter } = await evidence(attempt, policy);
    const payload = {
      reference: attempt.reference,
      currency: "INR",
      payment: "business-prepaid",
      items: [data.item],
      pincode: data.address.pincode,
      deliveryMethod: "standard",
      subscription: false,
      extras: false,
    };
    const quote = await adapter.quote(payload);
    validateQuote(data, policy, quote);
    submitted = await reserve(attempt, policy, data, quote);
    // Never move the HTTP write inside the retryable MongoDB transaction.
    const response = await adapter.submit(
      {
        ...payload,
        quoteId: quote.quoteId,
        totalPaise: submitted.totalPaise,
        address: data.address,
      },
      async () => {
        const { data: latest } = await evidence(attempt, policy);
        return (
          same(data, latest) &&
          quote.expiresAt > Date.now() + 10000 &&
          day() === day(Number(submitted.submittedAt)) &&
          !!(await Attempt.exists({ _id: attempt._id, status: "submitted",
            claimVersion: attempt.claimVersion }))
        );
      },
    );
    await complete(submitted, response, adapter);
  } catch (e) {
    if (submitted) await uncertain(line._id);
    else
      await reviewOnly(
        attempt,
        e.purchaseInput
          ? e.message
          : "Supplier check incomplete. Review manually.",
      );
  }
}
async function reconcile(attempt) {
  if (["checking", "stopping"].includes(attempt.status))
    return reviewOnly(
      attempt,
      "Pre-purchase check interrupted. Review manually.",
    );
  // A restarted process can only query an existing supplier reference.
  const lease = await Attempt.updateOne(
    { _id: attempt._id, ...active, due: { $lte: new Date() } },
    { $set: { due: new Date(Date.now() + 120000) } },
  );
  if (!lease.modifiedCount) return;
  try {
    const { adapter } = await settings(attempt.connection);
    check(
      adapter && adapter.key === attempt.adapterKey,
      "Restore supplier account for reconciliation.",
    );
    await complete(attempt, await adapter.lookup(attempt.reference), adapter);
  } catch {
    await uncertain(attempt._id);
  }
}
async function tick() {
  const control = await Control.findOneAndUpdate(
    { _id: "global" },
    { $setOnInsert: { paused: false } },
    { upsert: true, returnDocument: "after" },
  ).lean();
  const expired = await Attempt.find({
    status: { $in: ["checking", "stopping", "submitted", "uncertain"] },
    due: { $lte: new Date() },
  })
    .sort({ due: 1 })
    .limit(10)
    .lean();
  for (const a of expired) await reconcile(a);
  // If the server switch is turned off before a policy is disabled, safely
  // hand the eligible backlog to manual review. The versioned claim prevents
  // these lines being silently purchased when the switch is turned back on.
  if (control.automation !== false && !control.paused) {
    const policies = await Policy.find({ enabled: true }).lean();
    if (policies.length) {
      const enabled = new Map(policies.map((p) => [String(p._id), p]));
      const since = new Date(
        Math.max(
          Number(control.resumedAt || 0),
          Math.min(...policies.map((p) => Number(p.approvedAt || 0))),
        ),
      );
      const stream = Line.find({
        createdAt: { $gte: since },
        pending: true,
        status: waiting,
        $or: [{ version: 0 }, { released: true }],
        assignedTo: null,
        handoverTo: null,
        purchasedAt: null,
      })
        .sort({ _id: 1 })
        .lean()
        .cursor();
      let processed = 0;
      for await (const line of stream) {
        const order = await Order.findById(line.order)
          .select("createdAt +items.sourcing")
          .lean();
        const connection = order?.items?.[line.index]?.sourcing?.connection;
        if (
          !connection ||
          !ready(enabled.get(String(connection)), control, order, line)
        )
          continue;
        await purchase(line, connection);
        if (++processed >= 10) break;
      }
    }
  }
  await Control.updateOne(
    { _id: "global" },
    { $set: { lastCheck: new Date() } },
  );
}
function start() {
  let announced = false;
  let pending,
    timer,
    trackingPending,
    trackingTimer,
    stopped = false;
  // Slow delivery reads must never stall payment review or reconciliation.
  async function pollShipments() {
    trackingPending = tracking.pollTracking().catch(() =>
      console.warn("Supplier tracking check deferred."),
    );
    await trackingPending;
    if (!stopped) {
      trackingTimer = setTimeout(pollShipments, 60000);
      trackingTimer.unref();
    }
  }
  async function poll() {
    pending = tick().then(() => {
      if (!announced) console.info("Supplier purchasing check completed", JSON.stringify({ liveEnabled: vendors.liveEnabled() }));
      announced = true;
    }).catch(() =>
      console.warn("Supplier purchasing check deferred."),
    );
    await pending;
    if (!stopped) {
      timer = setTimeout(poll, vendors.liveEnabled() ? 10000 : 60000);
      timer.unref();
    }
  }
  poll();
  pollShipments();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(trackingTimer);
    await Promise.all([pending, trackingPending]);
  };
}
module.exports = { start, tick };
