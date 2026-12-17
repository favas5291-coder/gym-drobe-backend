"use strict";

const mongoose = require("mongoose");
const { Connection } = require("../../models/PartnerImport");
const Supplier = require("../../models/Supplier");
const {
  Attempt,
  Control,
  Audit,
  Policy,
  Budget,
} = require("../../models/Purchasing");
const { eligible, limits, check, day } = require("./rules");
const vendors = require("./adapter");
const { signingConfigured } = require("./shipments");

const supplierFields =
  "status +verification +fulfillment +marketplaceAccount +portalWorkspace";
const transaction = (work) =>
  mongoose.connection.transaction(work, {
    readPreference: "primary",
    writeConcern: { w: "majority" },
  });
const idCheck = (id) =>
  check(
    typeof id === "string" && mongoose.isObjectIdOrHexString(id),
    "Choose a connected brand.",
  );
async function settings(id, session = null) {
  const connection = await Connection.findById(id).session(session).lean();
  check(connection, "Connection not found.");
  const supplier = await Supplier.findById(connection.supplier)
    .select(supplierFields)
    .session(session)
    .lean();
  const policy = await Policy.findById(id).session(session).lean();
  const adapter = vendors.adapter(connection);
  return {
    adapter,
    connection,
    policy,
    direct: eligible(connection, supplier),
  };
}
async function test(id, actor) {
  idCheck(id);
  const { adapter, policy } = await settings(id);
  check(adapter, "An authorized supplier ordering API is required.");
  let valid = false;
  try {
    valid = await adapter.test();
  } catch {
    /* no remote errors in responses */
  }
  check(
    valid === true,
    "The supplier did not verify all ordering capabilities.",
  );
  await transaction(async (session) => {
    const fresh = await settings(id, session);
    check(
      fresh.adapter?.key === adapter.key &&
        fresh.policy?.generation === policy?.generation,
      "Connection changed. Test again.",
    );
    check(
      !fresh.policy?.enabled || fresh.policy.adapterKey === adapter.key,
      "Disable purchasing before changing accounts.",
    );
    await Policy.updateOne(
      { _id: id },
      {
        $set: {
          connection: id,
          adapterKey: adapter.key,
          testedAt: new Date(),
          testedBy: actor,
        },
      },
      { upsert: true, session },
    );
    await Audit.create(
      [{ event: "tested", at: new Date(), actor, connection: id }],
      { session },
    );
  });
}
async function configure(id, body, actor) {
  idCheck(id);
  check(typeof body?.enabled === "boolean", "Select a valid purchasing mode.");
  await transaction(async (session) => {
    const { adapter, policy, direct } = await settings(id, session);
    let approved = {};
    if (body.enabled) {
      check(
        vendors.liveEnabled(),
        "Live purchasing is disabled on the server.",
      );
      const control = await Control.findById("global").session(session).lean();
      check(
        !control?.paused && !policy?.enabled,
        "Check global pause and disable existing policy before enabling.",
      );
      check(
        body.approved === true && direct,
        "Confirm authorization, disclosures and direct dispatch.",
      );
      check(
        adapter &&
          policy?.adapterKey === adapter.key &&
          String(policy.testedBy) === String(actor) &&
          policy.testedAt <= Date.now() &&
          policy.testedAt > Date.now() - 15 * 60000,
        "Test the ordering connection first.",
      );
      approved = { approvedAt: new Date(), approvedBy: actor, ...limits(body) };
    }
    const changed = await Policy.updateOne(
      { _id: id },
      {
        $set: { ...approved, enabled: body.enabled },
        $inc: { generation: 1 },
        $unset: { testedAt: 1, testedBy: 1 },
      },
      { session },
    );
    check(changed.matchedCount, "Test the ordering connection first.");
    await Audit.create(
      [
        {
          event: body.enabled ? "enabled" : "disabled",
          at: new Date(),
          actor,
          connection: id,
          ...(body.enabled ? limits(body) : {}),
        },
      ],
      { session },
    );
  });
}
async function pause(paused, actor) {
  check(typeof paused === "boolean", "Choose pause or resume.");
  await transaction(async (session) => {
    if (!paused)
      check(
        await Control.exists({ _id: "global", paused: true }).session(session),
        "Purchasing was not paused.",
      );
    await Control.updateOne(
      { _id: "global" },
      { $set: { paused, ...(paused ? {} : { resumedAt: new Date() }) } },
      { upsert: true, session },
    );
    await Audit.create(
      [{ event: paused ? "paused" : "resumed", at: new Date(), actor }],
      { session },
    );
  });
}
async function dashboard() {
  const [control, sources, policies, counts, issues, held, tracking] = await Promise.all([
    Control.findById("global").lean(),
    Connection.find({})
      .select(
        "supplier brand origin name dispatchConfirmed paused currency pricingBasis",
      )
      .lean(),
    Policy.find({}).lean(),
    Attempt.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
    Attempt.find({
      $or: [
        { status: { $in: ["review", "uncertain", "submitted"] } },
        { status: "purchased", trackingDue: { $exists: true }, trackingFailures: { $gte: 3 } },
      ],
    })
      .select("orderNumber brand status reason updatedAt trackingFailures -_id")
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean(),
    Attempt.distinct("connection", { status: { $in: ["submitted", "uncertain"] } }),
    Attempt.aggregate([
      { $match: { status: "purchased", trackingDue: { $exists: true } } },
      { $group: {
        _id: null,
        monitored: { $sum: 1 },
        needsReview: { $sum: { $cond: [{ $gte: ["$trackingFailures", 3] }, 1, 0] } },
        lastSuccess: { $max: "$trackingCheckedAt" },
      } },
      { $project: { _id: 0 } },
    ]),
  ]);
  const [suppliers, budgets] = await Promise.all([
    Supplier.find({ _id: { $in: sources.map((c) => c.supplier) } })
      .select(supplierFields)
      .lean(),
    Budget.find({
      _id: { $in: sources.map((c) => c._id + "/" + day()) },
    }).lean(),
  ]);
  const index = (rows) => new Map(rows.map((r) => [String(r._id), r]));
  const onHold = new Set(held.map(String));
  const pMap = index(policies),
    sMap = index(suppliers),
    bMap = index(budgets);
  return {
    liveEnabled: vendors.liveEnabled(),
    paused: !!control?.paused,
    lastCheck: control?.lastCheck || null,
    tracking: tracking[0] || { monitored: 0, needsReview: 0, lastSuccess: null },
    issues: issues.map(({ trackingFailures, ...issue }) =>
      issue.status === "purchased" && trackingFailures >= 3
        ? { ...issue, reason: "Tracking checks failed. Verify the supplier connection and shipment." }
        : issue,
    ),
    counts: {
      review: 0,
      uncertain: 0,
      purchased: 0,
      submitted: 0,
      ...Object.fromEntries(counts.map((r) => [r._id, r.count])),
    },
    brands: sources.map((c) => {
      const id = String(c._id),
        policy = pMap.get(id),
        adapter = vendors.adapter(c);
      return {
        id,
        brand: c.brand || c.name || c.origin,
        connected: !!adapter,
        trackingEnabled: !!adapter?.tracking && signingConfigured(id),
        awaitingReceipt: onHold.has(id),
        directShipping: eligible(c, sMap.get(String(c.supplier))),
        enabled: policy?.enabled === true,
        preference: mode(policy),
        generation: policy?.generation ?? 0,
        waitMinutes: mode(policy) === "wait" ? policy.waitMinutes : 0,
        testedAt:
          adapter && adapter.key === policy?.adapterKey
            ? policy.testedAt || null
            : null,
        ...(policy?.approvedAt ? limits(policy) : {}),
        spentTodayPaise: bMap.get(id + "/" + day())?.spent || 0,
      };
    }),
  };
}
// Preference never grants authority to spend. The existing tested, approved
// supplier policy and global switch still govern every automatic attempt.
function mode(policy) {
  return policy?.enabled ? policy.preference ?? "automatic" : "manual";
}
async function preference(id, body, actor) {
  idCheck(id);
  const { preference, generation, waitMinutes } = body || {};
  check(["manual", "automatic", "wait"].includes(preference),
    "Choose a valid purchasing preference.");
  check(preference !== "wait" || (Number.isSafeInteger(waitMinutes) &&
    waitMinutes >= 1 && waitMinutes <= 1440), "Wait between 1 and 1440 minutes.");
  await transaction(async (session) => {
    const { policy } = await settings(id, session);
    check((policy?.generation ?? 0) === generation, "Settings changed. Refresh first.");
    check(preference === "manual" || policy?.enabled,
      "Automatic purchasing must already be authorized.");
    if (!policy?.enabled) return; // Manual is already the only permitted mode.
    const resumed = mode(policy) === "manual" && preference !== "manual";
    const at = new Date();
    const changed = await Policy.updateOne(
      { _id: id, enabled: true, generation: policy.generation },
      {
        $set: {
          preference,
          waitMinutes: preference === "wait" ? waitMinutes : 0,
          ...(resumed ? { resumedAt: at } : {}),
        },
        $inc: { generation: 1 },
      },
      { session },
    );
    check(changed.modifiedCount, "Settings changed. Refresh first.");
    await Audit.create([{ event: "preference-" + preference, at, actor, connection: id }], { session });
  });
}
function inScope(policy, control, order) {
  return Boolean(
    policy?.enabled && ["automatic", "wait"].includes(mode(policy)) &&
    control?.automation !== false && !control?.paused &&
    order.createdAt > policy.approvedAt &&
    (!policy.resumedAt || order.createdAt > policy.resumedAt) &&
    (!control?.resumedAt || order.createdAt > control.resumedAt),
  );
}
function waitUntil(policy, line) {
  if (mode(policy) !== "wait") return null;
  return new Date(Number(line.createdAt) + policy.waitMinutes * 60000);
}
function ready(policy, control, order, line) {
  const until = waitUntil(policy, line);
  return inScope(policy, control, order) && (!until || until <= Date.now());
}
module.exports = {
  settings,
  test,
  configure,
  preference,
  pause,
  dashboard,
  inScope,
  ready,
  waitUntil,
  transaction,
};
