"use strict";
const { randomUUID } = require("node:crypto");
const { Line, Monitor } = require("../../models/ManualFulfilment");
const { Listing, Connection } = require("../../models/PartnerImport");
const Order = require("../../models/Order");
const { manualItem, review, waiting } = require("./manualLine");
const key = "manual-purchase";
const orderFields =
  "orderNumber user createdAt items.sku items.product items.name items.brand items.image items.selectedSize items.selectedColor items.quantity items.price items.priceAllocation +items.sourcing +items.marketplace pricing payment metadata.demo metadata.inventoryReserved marketplaceResolutions cancellation.status returnRequest.status refund.status refund.submissionState status";

async function register() {
  const stream = Order.find({
    "items.sourcing.manualRetail": true,
    "payment.status": "paid",
    status: { $in: ["confirmed", "processing"] },
  })
    .select(
      "items.product +items.sourcing +items.marketplace payment.amountDue",
    )
    .lean()
    .cursor();
  await stream.eachAsync(
    async (orders) => {
      const writes = [];
      for (const order of orders) {
        if (order.payment?.amountDue > 0) continue;
        order.items.forEach((item, index) => {
          if (!manualItem(item)) return;
          const filter = { order: order._id, index };
          writes.push({
            updateOne: {
              filter,
              upsert: true,
              timestamps: false,
              update: {
                $setOnInsert: {
                  ...filter,
                  version: 0,
                  status: waiting,
                  open: true,
                  pending: true,
                  urgent: false,
                  alerts: [],
                  createdAt: new Date(),
                  updatedAt: new Date(),
                },
              },
            },
          });
        });
      }
      if (writes.length) await Line.bulkWrite(writes, { ordered: false });
    },
    { batchSize: 100 },
  );
}

// Read only the worker's authenticated, synchronized records, never the
// customer's address when running in background. Never make supplier requests.
async function hydrate(lines, withDelivery = false, session = null) {
  if (!lines.length) return [];
  const orders = await Order.find({
    _id: { $in: lines.map((line) => line.order) },
  })
    .select(orderFields + (withDelivery ? " shippingAddress" : ""))
    .session(session)
    .lean();
  const byId = (rows) => new Map(rows.map((row) => [String(row._id), row]));
  const orderMap = byId(orders);
  const targets = lines.flatMap((line) => {
    const order = orderMap.get(String(line.order));
    const item = order?.items?.[line.index];
    return manualItem(item) ? [{ line, order, source: item.sourcing }] : [];
  });
  const listings = await Listing.find({ _id: { $in: targets.map((t) => t.source.partnerListing) } })
      .select(
        "connection product canonical source externalId lastVerified problem discontinued verificationError publicationState publicationHold overrides.unpublish",
      )
      .session(session).lean();
  const connections = await Connection.find({
      _id: { $in: targets.map((t) => t.source.connection).filter(Boolean) },
    })
      .select("origin supplier platform statusSales currency paused lastError dispatchConfirmed awaitingPublication pricingBasis")
      .session(session).lean();
  const listingMap = byId(listings),
    connectionMap = byId(connections);
  return targets.map(({ line, order, source }) => ({
    line,
    order,
    listing: listingMap.get(String(source.partnerListing)),
    connection: connectionMap.get(String(source.connection)),
    result: review(
      order,
      line,
      listingMap.get(String(source.partnerListing)),
      connectionMap.get(String(source.connection)),
    ),
  }));
}
function indicators(result) {
  const { alerts, open, pending, urgent } = result;
  return { alerts, open, pending, urgent };
}

async function tick() {
  const token = randomUUID();
  const until = () => new Date(Date.now() + 120000);
  try {
    await Monitor.findOneAndUpdate(
      { _id: key, until: { $lte: new Date() } },
      { $set: { until: until(), token } },
      { upsert: true },
    );
  } catch (e) {
    if (e.code === 11000) return false;
    throw e;
  }
  try {
    await register();
    await Line.find({ open: true })
      .lean()
      .cursor()
      .eachAsync(
        async (lines) => {
          const batch = await hydrate(lines);
          const writes = [];
          for (const { line, result } of batch) {
            const next = indicators(result);
            if (JSON.stringify(next) !== JSON.stringify(indicators(line)))
              writes.push({
                updateOne: {
                  filter: { _id: line._id, version: line.version },
                  update: { $set: next },
                },
              });
          }
          const held = await Monitor.updateOne(
            { _id: key, token },
            { $set: { until: until() } },
          );
          if (!held.matchedCount) throw Error("Lost monitor lease");
          if (writes.length) await Line.bulkWrite(writes, { ordered: false });
        },
        { batchSize: 100 },
      );
    await Monitor.updateOne(
      { _id: key, token },
      { $set: { lastCheck: new Date() } },
    );
    return true;
  } finally {
    await Monitor.updateOne(
      { _id: key, token },
      { $set: { until: new Date(0) } },
    );
  }
}
async function summary() {
  const [pending, urgent, state] = await Promise.all([
    Line.countDocuments({ pending: true }),
    Line.countDocuments({ urgent: true }),
    Monitor.findById(key).lean(),
  ]);
  return { pending, urgent, lastCheck: state?.lastCheck || null };
}
function start() {
  let timer,
    work,
    stopped = false;
  const poll = () => {
    work = tick()
      .catch(() =>
        console.warn("Manual purchase monitoring delayed. Retrying."),
      )
      .finally(() => {
        if (!stopped) {
          timer = setTimeout(poll, 60000);
          timer.unref();
        }
      });
  };
  poll();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await work;
  };
}
module.exports = { tick, summary, start, hydrate, indicators };
