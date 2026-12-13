"use strict";
const {
  Connection,
  Listing,
  Audit,
  Digest,
  Job,
} = require("../models/PartnerImport");
const { summary, nextRun } = require("../utils/partner/inventory");
const { attentionQuery } = require("../utils/partner/automationReport");
const { enqueue } = require("../utils/partner/worker");
const Supplier = require("../models/Supplier");
module.exports = function inventoryRoutes(router, handle, bad) {
  router.get(
    "/inventory",
    handle(async (req) => {
      const { source, status, supplier, after } = req.query;
      const connections = await Connection.find()
        .select(
          "name origin supplier interval lastStockSync lastError paused nextRun syncStock",
        )
        .lean();
      const names = new Map(
        (
          await Supplier.find({
            _id: { $in: connections.map((c) => c.supplier) },
          })
            .select("name businessName")
            .lean()
        ).map((s) => [String(s._id), s.businessName || s.name]),
      );
      const sources = connections.map((c) => ({
        ...c,
        supplierName: names.get(String(c.supplier)) || String(c.supplier),
        stale:
          !!c.lastError ||
          !c.lastStockSync ||
          Date.now() - c.lastStockSync >
            Math.max(c.interval || 1440, 15) * 120000,
      }));
      const ids = sources
        .filter(
          (c) =>
            (!source || String(c._id) === source) &&
            (!supplier || String(c.supplier) === supplier),
        )
        .map((c) => c._id);
      const query = { connection: { $in: ids } };
      if (after) query._id = { $gt: after };
      if (status === "discontinued") query.discontinued = true;
      else if (status === "attention") Object.assign(query, attentionQuery);
      else if (status === "failed")
        query.$or = [
          { verificationError: { $gt: "" } },
          {
            connection: {
              $in: sources.filter((s) => s.stale).map((s) => s._id),
            },
          },
        ];
      else if (status === "restocked")
        query["inventory.restockedAt"] = {
          $gte: new Date(Date.now() - 86400000),
        };
      else if (status === "unknown") {
        query["inventory.state"] = { $in: [null, "unknown"] };
        query.discontinued = { $ne: true };
      } else if (["in", "out", "partial"].includes(status)) {
        query["inventory.state"] = status;
        query.discontinued = { $ne: true };
      }
      const rows = await Listing.find(query)
        .sort({ _id: 1 })
        .limit(41)
        .select(
          "connection externalId product canonical source.name source.images source.sku source.variants.sku lastVerified inventory verificationError problem discontinued",
        )
        .populate("product", "name image sku brand isActive")
        .lean();
      const more = rows.length > 40;
      if (more) rows.pop();
      if (after) return { rows, more };
      const [stats, history, report, running] = await Promise.all([
        summary(),
        Audit.find({
          connection: { $in: ids },
          type: {
            $in: [
              "sold-out",
              "restocked",
              "variant-out",
              "stock-change",
              "connection-failure",
              "sync-incomplete",
              "product-error",
              "discontinued",
              "schedule",
            ],
          },
        })
          .sort({ createdAt: -1 })
          .limit(60)
          .select("connection message type createdAt")
          .lean(),
        Digest.findOne().sort({ _id: -1 }).select("status stats.automation").lean(),
        Job.find({ active: true })
          .select("connection status discovered due")
          .lean(),
      ]);
      return { rows, more, stats, sources, history, report, running };
    }),
  );
  router.post(
    "/inventory",
    handle(async (req) => {
      const { action, source, interval } = req.body;
      if (action === "schedule") {
        if (![0, 5, 15, 30, 60, 360, 720, 1440].includes(interval))
          throw bad("Invalid frequency");
        const c = await Connection.findById(source);
        if (!c) throw bad("Select a brand");
        c.interval = interval;
        c.scheduleVersion = 1;
        if (interval) c.syncStock = true;
        c.nextRun = c.paused ? null : nextRun(interval);
        c.configurationRevision++;
        c.feedEtag = null;
        await c.save();
        await Audit.create({
          connection: c._id,
          type: "schedule",
          actor: req.user._id,
          message: interval
            ? "Stock checks every " + interval + " minutes"
            : "Manual checks or signed webhook only",
        });
        return {};
      }
      if (
        !["sync", "retry", "all"].includes(action) ||
        (!source && action !== "all")
      )
        throw bad("Select a brand");
      const connections = await Connection.find({
        ...(action === "all" ? {} : { _id: source }),
        paused: { $ne: true },
        syncStock: true,
      }).select("_id");
      let count = 0;
      for (const c of connections) {
        const active = await enqueue(c._id, "sync", req.user._id);
        if (action === "retry" && active)
          await Job.updateOne(
            {
              _id: active._id,
              status: { $in: ["partial", "queued"] },
              scanError: { $gt: "" },
            },
            { $set: { due: new Date() } },
          );
        count++;
      }
      return { count };
    }),
  );
};
