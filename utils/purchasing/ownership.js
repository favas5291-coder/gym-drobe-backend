"use strict";
const { Attempt, Policy, Control } = require("../../models/Purchasing");
const Supplier = require("../../models/Supplier");
const User = require("../../models/User");
const Ticket = require("../../models/SupportTicket");
const { serialize, awaitingReceipt } = require("../partner/manualLine");
const { hydrate } = require("../partner/manualMonitor");
const { eligible, verifiedOrder } = require("./rules");
const vendors = require("./adapter");
const { inScope, waitUntil } = require("./policy");

// Match the authenticated customer's cases, including older tickets where
// the user entered the order number instead of the internal ID.
async function reviewHolds(orders, session) {
  const owners = orders.filter(o => o.user);
  if (!owners.length) return new Set();
  const tickets = await Ticket.find({
    priority: "review",
    status: { $in: ["open", "waiting"] },
    $or: owners.map(o => ({
      user: o.user,
      orderId: { $in: [String(o._id), o.orderNumber] },
    })),
  }).select("orderId").session(session).lean();
  return new Set(tickets.map(t => t.orderId));
}
function held(holds, order) {
  return holds.has(String(order._id)) || holds.has(order.orderNumber);
}

function decision(row, actor, attempt, policy, control, operator, supplier, hold) {
  const { order, line, result, connection, listing } = row;
  const view = serialize(order, line, result);
  const assignedToMe = Boolean(line.assignedTo && String(line.assignedTo) === String(actor));
  const assignedTo = line.assignedTo ? operator?.name || "Administrator" : null;
  const checking = attempt?.status === "checking" && line.status === "Automatic purchasing";
  const stopping = !!line.handoverTo || attempt?.status === "stopping";
  const submitted = ["submitted", "uncertain"].includes(attempt?.status) ||
    line.status === "Purchase reconciliation" || !!attempt?.submittedAt;
  const purchased = !!line.purchasedAt || !!attempt?.purchasedAt || attempt?.status === "purchased";
  const safe = verifiedOrder(order, true) && !hold &&
    !line.supplierOrderNumber && !purchased && !submitted && !stopping &&
    (result.pending || checking);
  const available = !line.assignedTo && (!attempt || ["review", "released"].includes(attempt.status));
  // A response may race release and re-claim by another operator. Never
  // combine a stale owner from the first read with a newer manual intent.
  const owner = safe && assignedToMe && attempt?.status === "manual" &&
    attempt.claimVersion === line.version;
  const authorized = connection && eligible(connection, supplier) &&
    !connection.awaitingPublication && listing?.publicationState === "published" &&
    !listing.publicationHold && !listing.overrides?.unpublish &&
    !listing.source?.publicationRestricted && !listing.source?.discontinued;
  // A claim may stop automation while a listing needs attention. No link or
  // recipient details are authorized until the source checks also pass.
  const canClaim = Boolean(safe && (available || (checking && !line.assignedTo)));
  const waitingReceipt = line.status === awaitingReceipt;
  const canOpen = owner && !waitingReceipt && authorized && !!view.sourceUrl && view.sourceEligible;
  // A manual purchase can consume the last unit. Reconcile an existing
  // receipt only for the same validated supplier, product and exact option.
  // No other operator, automatic submission or changed identity qualifies.
  const receiptOnly = Boolean(owner && authorized && result.sourceUrl &&
    (waitingReceipt || view.availability !== "available"));
  const auto = Boolean(inScope(policy, control, order) && connection &&
    vendors.liveEnabled() && policy.adapterKey &&
    vendors.adapter(connection)?.key === policy.adapterKey);
  const queued = safe && available && auto && (line.version === 0 || line.released);
  const until = queued && waitUntil(policy, line);
  const canRelease = Boolean(owner && auto && line.status === "Awaiting purchase");
  let purchaseState = view.status;
  if (purchased) purchaseState = line.purchasedAt ? view.status : "Supplier order confirmed";
  else if (submitted) purchaseState = "Purchase reconciliation";
  else if (stopping) purchaseState = "Waiting for automation to stop";
  else if (checking) purchaseState = "Automatic check in progress";
  else if (hold) purchaseState = "Customer issue under review";
  else if (owner && waitingReceipt) purchaseState = "Check supplier receipt";
  else if (owner) purchaseState = "Assigned to you";
  else if (safe && assignedTo) purchaseState = "Assigned to " + assignedTo;
  else if (queued) purchaseState = until > Date.now() ? "Waiting for takeover" : "Automatic purchasing";
  else if (canClaim && available && view.status === "Awaiting purchase")
    purchaseState = "Manual purchase needed";
  else if (view.pending && !canClaim) purchaseState = "Review order before purchasing";
  if (owner && !canOpen && !view.alerts.length)
    view.alerts.push("Verify the original supplier, listing and delivery eligibility.");
  if (!canOpen) {
    view.sourceUrl = null;
    view.deliveryText = "";
  }
  if ((!line.purchasedAt && !owner) || (line.assignedTo && !assignedToMe))
    view.allowedStatuses = [];
  if (owner && !canOpen && !receiptOnly)
    view.allowedStatuses = view.allowedStatuses.filter(s => s !== "Purchased");
  return {
    ...view, assignedToMe, assignedTo, canClaim, canRelease, purchaseState, receiptOnly,
    waitUntil: until > Date.now() ? until : null,
  };
}

// One projection for both admin screens and their direct API actions.
// Reads inside a MongoDB transaction must execute sequentially.
async function decisions(lines, actor, session = null) {
  const rows = await hydrate(lines, true, session);
  if (!rows.length) return [];
  const map = docs => new Map(docs.map(doc => [String(doc._id), doc]));
  const lookup = async (model, ids, fields) => {
    const unique = [...new Set(ids.filter(Boolean).map(String))];
    if (!unique.length) return new Map();
    return map(await model.find({ _id: { $in: unique } }).select(fields).session(session).lean());
  };
  const attempts = await lookup(Attempt, lines.map(l => l._id),
    "status order index claimVersion submittedAt purchasedAt reference");
  const policies = await lookup(Policy, rows.map(r => r.connection?._id),
    "enabled preference resumedAt approvedAt waitMinutes adapterKey");
  const operators = await lookup(User, lines.map(l => l.assignedTo), "name");
  const suppliers = await lookup(Supplier, rows.map(r => r.connection?.supplier),
    "status +verification +fulfillment +portalWorkspace +marketplaceAccount");
  const control = await Control.findById("global").session(session).lean();
  const holds = await reviewHolds([...map(rows.map(r => r.order)).values()], session);
  return rows.map(row => {
    const { line, connection, order } = row;
    const attempt = attempts.get(String(line._id));
    if (attempt && (attempt.index !== line.index || String(attempt.order) !== String(order._id)))
      throw Error("Inconsistent purchase ledger");
    const view = decision(row, actor, attempt, policies.get(String(connection?._id)), control,
      operators.get(String(line.assignedTo)), suppliers.get(String(connection?.supplier)),
      held(holds, order));
    return { ...row, attempt, view };
  });
}
module.exports = { decisions, reviewHolds, held };
