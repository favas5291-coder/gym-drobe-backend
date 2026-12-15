"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { Revision, Daily, Lease, Receipt, Briefing } = require("../../models/Operations");
const Order = require("../../models/Order");
const Supplier = require("../../models/Supplier");
const { Line } = require("../../models/ManualFulfilment");
const {
  dateKey,
  day,
  startOf,
  reconcile,
  summary,
  accumulate,
} = require("./ledger");
const { Attempt } = require("../../models/Purchasing");
const { Entitlement } = require("../../models/Marketplace");
const { activity } = require("../partner/automationReport");
const { Audit, Listing, Job } = require("../../models/PartnerImport");
const { nameOf, leaders, previousWindow, briefingWindow, priorities } = require("./insights");
const supervisor = require("./supervisor");
const traffic = require("./traffic");

const projection = {
  orderNumber: 1,
  createdAt: 1,
  updatedAt: 1,
  status: 1,
  "items.quantity": 1,
  "items.sourcing.sourceUnitPaise": 1,
  "cancellation.status": 1,
  "returnRequest.status": 1,
  payment: 1,
  pricing: 1,
  "refund.status": 1,
  "refund.submissionState": 1,
  "refund.amount": 1,
  "refund.reference": 1,
};
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reference = (value) => (value ? digest(value) : undefined);

// Read only necessary fields from non-test orders. Both automatic purchases and
// manual purchases share one line ledger. Summing attempts would count retries.
async function scan(filter, consume, limit = 0, { ranking, aggregate } = {}) {
  const cursor = Order.collection.find(
    { ...filter, "metadata.demo": false },
    {
      projection: ranking
        ? { ...projection, "items.brand": 1, "items.name": 1, "items.product": 1, "items.sourcing.supplier": 1 }
        : projection,
      batchSize: 100,
      ...(limit ? { limit, sort: { createdAt: -1, _id: -1 } } : {}),
    },
  );
  async function consumeBatch(orders) {
    const lines = await Line.find({ order: { $in: orders.map((o) => o._id) } })
      .select(
        "order index status supplierOrderNumber purchasedAt purchasePaise shippingPaise expensesPaise urgent version",
      )
      .sort({ order: 1, index: 1 })
      .lean();
    function byOrder(rows) {
      const groups = new Map();
      for (const l of rows) {
        const key = String(l.order);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(l);
      }
      return groups;
    }
    const groups = byOrder(lines);
    const inBatch = { order: { $in: orders.map((o) => o._id) } };
    const [receipts, attempts, settlements] = await Promise.all([
      Receipt.find(inBatch).sort({ order: 1, sequence: -1 }).lean(),
      Attempt.find({ ...inBatch, status: { $in: ["purchased", "submitted", "uncertain"] } })
        .select(
          "order line purchasePaise shippingPaise expensesPaise supplierOrderNumber status",
        )
        .lean(),
      Entitlement.find(inBatch)
        .select(
          "order targetAmount pendingAmount paidAmount withheldAmount recoverySettledAmount",
        )
        .lean(),
    ]);
    const attemptsByOrder = byOrder(attempts);
    const settlementsByOrder = byOrder(settlements);
    const latest = new Map();
    for (const r of receipts)
      if (!latest.has(String(r.order))) latest.set(String(r.order), r);
    const entries = orders.map((order) => {
      const purchases = groups.get(String(order._id)) || [];
      const previous = latest.get(String(order._id));
      // Edits to prices, refunds or purchase amounts invalidate old confirmations.
      // Summaries do not persist order revisions. Only calculate a digest
      // for them if a saved receipt actually needs verification.
      const source = aggregate && !previous ? null : digest([
        order._id,
        order.pricing,
        order.payment,
        order.refund,
        order.cancellation,
        order.returnRequest,
        purchases.map((l) => [
          l.index,
          l.purchasePaise,
          l.shippingPaise,
          l.expensesPaise,
          l.supplierOrderNumber,
        ]),
      ]);
      const current = previous?.source === source ? previous : null;
      const orderAttempts = attemptsByOrder.get(String(order._id)) || [];
      const entry = reconcile(
        order,
        purchases,
        current,
        orderAttempts.filter(attempt => attempt.status === "purchased"),
        settlementsByOrder.get(String(order._id)),
        orderAttempts.some(attempt => ["submitted", "uncertain"].includes(attempt.status)),
      );
      if (previous && !current) {
        entry.realizedContribution = null;
        entry.unresolvedCosts = true;
        entry.reasons.push("Reconfirm costs after the order changed");
      }
      ranking?.consume(entry, order.items);
      if (aggregate) return { entry };
      entry.evidenceVersion = digest([source, previous?._id, order.updatedAt]);
      const refs = {
        source,
        sequence: previous?.sequence || 0,
        receipt: current?._id,
        confirmedBy: current?.by,
        payment: reference(
          order.payment?.razorpayPaymentId || order.payment?.transactionId,
        ),
        refund: reference(order.refund?.reference),
        sourceUpdatedAt: order.updatedAt,
        purchases: purchases.map((l) => ({
          line: l._id,
          index: l.index,
          version: l.version,
          amount: l.purchasePaise,
          shipping: l.shippingPaise,
          expenses: l.expensesPaise,
          reference: reference(l.supplierOrderNumber),
          at: l.purchasedAt,
          status: l.status,
        })),
      };
      return { entry, order: order._id, refs };
    });
    await consume(entries);
  }
  let batch = [];
  for await (const order of cursor) {
    batch.push(order);
    if (batch.length === 100) {
      await consumeBatch(batch);
      batch = [];
    }
  }
  if (batch.length) await consumeBatch(batch);
}

async function report(since, until, renew, rank = true) {
  const result = summary();
  const ranking = rank ? leaders() : null;
  await scan({ createdAt: { $gte: since, $lt: until } }, async (rows) => {
    for (const { entry } of rows) accumulate(result, entry);
    if (renew) await renew();
  }, 0, { ranking, aggregate: true });
  if (!ranking) return result;
  const supplier = ranking.supplier();
  const supplierName = supplier &&
    nameOf((await Supplier.findById(supplier.id).select("name -_id").lean())?.name);
  return {
    ...result,
    ...ranking.result(),
    lossSupplier: supplierName ? { name: supplierName, orders: supplier.orders } : null,
    priorities: priorities(result.counts),
  };
}

async function periodReport(period, asOf) {
  const { since, until } = previousWindow(period, asOf);
  const [current, previous] = await Promise.all([
    report(startOf(period, asOf), asOf),
    report(since, until, null, false),
  ]);
  return { ...current, comparison: { since, until, ...previous } };
}

async function ledger(since, until, limit) {
  const entries = [];
  await scan(
    { createdAt: { $gte: since, $lt: until } },
    (rows) => {
      for (const { entry } of rows) entries.push(entry);
    },
    limit,
  );
  return entries;
}

async function closeDay(start, renew, until = new Date(+start + day), target = Daily) {
  const result = await report(start, until, renew);
  const range = { $gte: start, $lt: until };
  const [imported, events, jobs, technical, responses] = await Promise.all([
    Listing.countDocuments({ createdAt: range }),
    activity(
      Audit.find({
        createdAt: range,
        type: {
          $in: ["imported", "updated", "sold-out", "restocked", "variant-out"],
        },
      })
        .select(
          "listing type before.price after.price before.isActive after.isActive before.stock after.stock before.variantPrices after.variantPrices before.variants after.variants before.availabilityOptions after.availabilityOptions",
        )
        .lean()
        .cursor({ batchSize: 100 }),
    ),
    Job.aggregate([
      { $match: { updatedAt: range, active: false } },
      { $group: { _id: null, repaired: { $sum: "$repaired" } } },
    ]),
    supervisor.summary(range).catch(() => null),
    traffic.summary(range).catch(() => null),
  ]);
  Object.assign(result.counts, events, technical, responses, {
    imported,
    repaired: jobs[0]?.repaired || 0,
  });
  result.priorities = priorities(result.counts);
  await renew();
  await target.updateOne(
    { _id: dateKey(start) },
    {
      $setOnInsert: { ...result, until, recordedAt: new Date() },
    },
    { upsert: true },
  );
}

// Run the 21:00 digest independently of the regular four-minute ledger lease.
// The unique day id makes retries after shutdown and lease expiry idempotent.
async function briefing(now = new Date()) {
  const { since, until } = briefingWindow(now);
  const key = dateKey(since);
  const id = "operations-briefing";
  const token = randomUUID();
  const extend = () => new Date(Date.now() + 120000);
  try {
    await Lease.findOneAndUpdate(
      { _id: id, until: { $lte: new Date() }, lastDay: { $ne: key } },
      { $set: { token, heartbeat: now, until: extend() } },
      { upsert: true, returnDocument: "after" },
    ).lean();
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
  async function renew() {
    const result = await Lease.updateOne(
      { _id: id, token },
      { $set: { until: extend(), heartbeat: new Date() } },
    );
    if (!result.matchedCount) throw Error("Briefing lease expired.");
  }
  try {
    await closeDay(since, renew, until, Briefing);
    await Lease.updateOne(
      { _id: id, token },
      { $set: { lastDay: key, lastWork: new Date(), until: new Date(0) } },
    );
    return true;
  } catch (error) {
    await Lease.updateOne(
      { _id: id, token },
      { $set: { until: new Date(0), errorAt: new Date() } },
    );
    throw error;
  }
}

function startBriefing() {
  let stopped = false, timer, work;
  function schedule() {
    const now = new Date();
    const { since, next } = briefingWindow(now);
    work = briefing(now)
      .then(async (done) => done || Boolean(await Briefing.exists({ _id: dateKey(since) })))
      .catch(() => {
        console.warn("Evening operations report deferred.");
        return false;
      })
      .then((done) => {
        const wait = Math.max(1000, +next - Date.now());
        if (!stopped) timer = setTimeout(schedule, done ? wait : Math.min(wait, 180000)).unref();
      });
  }
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await work;
  };
}

const id = "finance";
async function tick() {
  const token = randomUUID(),
    now = new Date();
  const extend = () => new Date(Date.now() + 120000);
  let state;
  try {
    state = await Lease.findOneAndUpdate(
      { _id: id, until: { $lte: now } },
      { $set: { token, heartbeat: now, until: extend() } },
      { upsert: true, returnDocument: "after" },
    ).lean();
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
  try {
    async function renew() {
      const result = await Lease.updateOne(
        { _id: id, token },
        { $set: { until: extend(), heartbeat: new Date() } },
      );
      if (!result.matchedCount) throw Error("Finance lease expired.");
    }
    // Overlap scans to catch updates committing during a prior read. The digest
    // covers both sides of the join. Replaying a partial batch is idempotent.
    async function persist(rows) {
      await renew();
      await Revision.bulkWrite(
        rows.map((row) => ({
          updateOne: {
            filter: { _id: digest(row) },
            update: { $setOnInsert: { ...row, observedAt: new Date() } },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    }
    const since = state.watermark ? new Date(+state.watermark - 60000) : null;
    await scan(since ? { updatedAt: { $gte: since, $lte: now } } : {}, persist);
    if (since) {
      for (const [Source, field] of [
        [Receipt, "at"],
        [Line, "updatedAt"],
        [Attempt, "updatedAt"],
        [Entitlement, "updatedAt"],
      ]) {
        await Source.find({ [field]: { $gte: since, $lte: now } })
          .select("order")
          .lean()
          .cursor()
          .eachAsync(
            (rows) => scan({ _id: { $in: rows.map((r) => r.order) } }, persist),
            { batchSize: 100 },
          );
      }
    }
    const today = startOf("today", now);
    // Close a maximum of seven missed days per tick to bound wake-up work.
    let lastDay = state.lastDay;
    let date = lastDay
      ? Date.parse(lastDay + "T00:00:00+05:30") + day
      : +today - day;
    for (let i = 0; date < today && i < 7; i++, date += day) {
      await renew();
      await closeDay(new Date(date), renew);
      lastDay = dateKey(date);
    }
    const result = await Lease.updateOne(
      { _id: id, token },
      {
        $set: {
          lastDay,
          watermark: now,
          lastWork: new Date(),
          until: new Date(Date.now() + 240000),
        },
      },
    );
    return result.matchedCount === 1;
  } catch (error) {
    await Lease.updateOne(
      { _id: id, token },
      { $set: { until: new Date(0), errorAt: new Date() } },
    );
    throw error;
  }
}

function start() {
  const stopAlerts = require("./alerts").start();
  const stopSupervisor = supervisor.start();
  const stopFounder = require("./founder").start();
  const stopSpeed = require("./performance").start();
  const stopStandby = require("./serviceMonitor").start();
  const stopWatchdog = require("./watchdog").start();
  const stopBriefing = startBriefing();
  let stopped = false,
    timer,
    work;
  function poll() {
    work = tick()
      .then(done => {
        if (done) console.info("Order reconciliation checkpoint saved");
      })
      .catch(() => console.warn("Order reconciliation deferred."))
      .finally(() => {
        if (!stopped) {
          timer = setTimeout(poll, 60000);
          timer.unref();
        }
      });
  }
  poll();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await Promise.all([stopFounder(), stopSpeed(), stopStandby(), stopAlerts(), stopSupervisor(), stopWatchdog(), stopBriefing(), work]);
  };
}
const invalid = (status, message) =>
  Object.assign(Error(message), { status, expenseInput: true });
async function confirm(orderId, actor, input) {
  if (
    !input ||
    typeof input !== "object" ||
    !/^[0-9a-f]{24}$/.test(orderId) ||
    typeof input.reference !== "string" ||
    !/^[a-zA-Z0-9._/-]{6,100}$/.test(input.reference)
  )
    throw invalid(400, "Enter a valid receipt reference.");
  const values = {};
  for (const key of [
    "gatewayPaise",
    "taxPaise",
    "returnShippingPaise",
    "otherPaise",
    "reimbursementPaise",
  ]) {
    const value = input[key];
    if (!Number.isSafeInteger(value) || value < 0 || value > 1e10)
      throw invalid(400, "Enter all confirmed costs and credits in paise.");
    values[key] = value;
  }
  const order = new (require("mongoose").Types.ObjectId)(orderId);
  let row;
  await scan({ _id: order }, (rows) => {
    row = rows[0];
  });
  const entry = row?.entry;
  if (
    !entry?.canConfirmExpenses ||
    input.evidenceVersion !== entry.evidenceVersion
  )
    throw invalid(
      409,
      "Refresh the ledger and confirm the order and costs again.",
    );
  if (
    values.reimbursementPaise &&
    (!(entry.refunds > 0 || entry.returned || entry.cancelled) ||
      values.reimbursementPaise > entry.purchases + entry.shipping)
  )
    throw invalid(400, "Check the refund and supplier reimbursement amounts.");
  try {
    await Receipt.create({
      order,
      by: actor,
      at: new Date(),
      reference: input.reference.toUpperCase(),
      ...values,
      source: row.refs.source,
      sequence: row.refs.sequence + 1,
    });
  } catch (error) {
    if (error.code === 11000)
      throw invalid(
        409,
        "Existing receipt or concurrent update. Refresh to review.",
      );
    throw error;
  }
}
module.exports = { start, tick, briefing, report, periodReport, ledger, confirm };
