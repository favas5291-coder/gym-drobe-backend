const express = require("express");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const {
  Connection,
  Job,
  Listing,
  Audit,
  Failure,
  Receipt,
} = require("../models/PartnerImport");
const Product = require("../models/Product");
const Supplier = require("../models/Supplier");
const { enqueue } = require("../utils/partner/worker");
const verification = require("../utils/partner/verificationQueue");
const { snapshot } = require("../utils/partner/scanProgress");
const { secureUrl, encrypt, decrypt } = require("../utils/partner/access");
const { quote, estimateProfit } = require("../utils/partner/pricing");
const { plain } = require("../utils/partner/product");
const bad = (message) => Object.assign(Error(message), { status: 400 });
const handle = (fn) => async (req, res) => {
  try {
    res.json({ success: true, ...(await fn(req)) });
  } catch (e) {
    const status =
      e.status ||
      (e.name === "ValidationError" || e.name === "CastError"
        ? 400
        : e.code === 11000
          ? 409
          : 500);
    res.status(status).json({
      success: false,
      message:
        status === 500
          ? "Partner operation could not be completed."
          : e.message,
    });
  }
};
const quotas = new Map();
function limit(req, res, next) {
  const key = String(req.user?._id || req.ip),
    now = Date.now();
  if (quotas.size > 5000)
    for (const [k, v] of quotas) if (v.until <= now) quotas.delete(k);
  const slot = quotas.get(key);
  if (slot && slot.until > now) {
    if (++slot.count > 120)
      return res.status(429).json({ message: "Please retry in a minute." });
  } else quotas.set(key, { until: now + 60000, count: 1 });
  next();
}
const publicConfig = (s) => ({
  id: s._id,
  name: s.name,
  brand: s.brand,
  origin: s.origin,
  reservationUrl: s.reservationUrl,
  feed: s.feed,
  supplier: s.supplier,
  platform: s.platform,
  stale:
    Boolean(s.lastError) ||
    !s.lastSuccess ||
    Date.now() - new Date(s.lastSuccess).getTime() >
      Math.max(s.interval || 5, 5) * 120000,
  mrpRequired: s.mrpRequired,
  mrpAutomation:require("../utils/partner/mrpFeed").summary(s.mrpDraft||s.mrpPolicy),
  mrpDraftStatus:s.mrpDraft?.check,
  sheetsAccount:process.env.PARTNER_SHEETS_CLIENT_EMAIL||"",
  dispatchConfirmed: s.dispatchConfirmed,
  statusSales: s.statusSales, repairEnabled:s.repairEnabled,
  categoryMap: s.categoryMap,
  defaultCategory: s.defaultCategory,
  ...require("./pricingRoutes").rules(s),
  canRestorePricing: !!s.previousPricing,
  lastStockSync: s.lastStockSync,
  lastPriceSync: s.lastPriceSync,
  markup: s.markup,
  interval: s.interval,
  rounding: s.rounding,
  autoPublish: s.autoPublish,
  releaseWhenReady: !!s.releaseWhenReady,
  awaitingPublication: !!s.awaitingPublication,
  showPending: require("../utils/partner/storeVisibility").authorized(s),
  contentApproved: Boolean(s.cataloguePermission?.approvedAt &&
    s.cataloguePermission.origin === s.origin &&
    String(s.cataloguePermission.supplier) === String(s.supplier)),
  ceilingProfit: s.ceilingProfit,
  importNew: s.importNew,
  syncStock: s.syncStock,
  syncPrice: s.syncPrice,
  paused: s.paused,
  nextRun: s.nextRun,
  lastSuccess: s.lastSuccess,
  lastError: s.lastError,
  failures: s.failures,
  currency: s.currency,
  revision: s.configurationRevision,
});
function settings(body) {
  const out = {};
  for (const k of [
    "syncStock",
    "syncPrice",
    "autoPublish",
    "importNew",
    "dispatchConfirmed",
    "mrpRequired",
  ]) {
    if (body[k] !== undefined) {
      if (typeof body[k] !== "boolean")
        throw bad("Choose a valid " + k + " setting.");
      out[k] = body[k];
    }
  }
  if (body.priceMode !== undefined) {
    if (
      !["smart99", "exact99", "fixed", "percentage", "manual"].includes(
        body.priceMode,
      )
    )
      throw bad("Invalid pricing method.");
    out.priceMode = body.priceMode;
  }
  if (body.fixedAmount !== undefined) {
    try {
      out.fixedAmount =
        require("../utils/partner/pricing").hundredths(
          body.fixedAmount,
          "fixed markup",
          10000000000,
        ) / 100;
    } catch (e) {
      throw bad(e.message);
    }
  }
  if (body.pricingBasis !== undefined) {
    if (!["retail", "supplierCost"].includes(body.pricingBasis))
      throw bad("Choose a supported markup basis.");
    out.pricingBasis = body.pricingBasis;
  }
  if (body.markup !== undefined) {
    try {
      quote({ sourcePrice: 1, markup: body.markup, currency: "INR" });
    } catch {
      throw bad(
        "Enter a markup from 0 to 1000 percent with up to two decimal places.",
      );
    }
    out.markup = Number(body.markup);
  }
  if (body.defaultCategory !== undefined)
    out.defaultCategory = plain(body.defaultCategory, 100);
  if (body.categoryMap !== undefined) {
    if (
      !body.categoryMap ||
      Array.isArray(body.categoryMap) ||
      typeof body.categoryMap !== "object" ||
      Object.keys(body.categoryMap).length > 200
    )
      throw bad("Invalid category mapping.");
    for (const [k, v] of Object.entries(body.categoryMap))
      if (
        !k ||
        k.length > 100 ||
        /[.$]/.test(k) ||
        ["constructor", "prototype", "__proto__"].includes(k) ||
        typeof v !== "string" ||
        !v.trim() ||
        v.length > 100
      )
        throw bad("Invalid category name.");
    out.categoryMap = body.categoryMap;
  }
  if (body.rounding !== undefined) {
    if (!["rupee", "paise"].includes(body.rounding))
      throw bad("Invalid rounding.");
    out.rounding = body.rounding;
  }
  if (body.interval !== undefined) {
    if (![0, 5, 15, 30, 60, 360, 720, 1440].includes(body.interval))
      throw bad("Invalid sync interval.");
    out.interval = body.interval;
  }
  if (body.currency !== undefined) {
    if (!["", "INR"].includes(body.currency))
      throw bad("Only verified INR prices are supported.");
    out.currency = body.currency;
  }
  return out;
}
const sourceFor = async (id) => {
  const row = await Connection.findById(id);
  if (!row)
    throw Object.assign(Error("Connection not found."), { status: 404 });
  return row;
};
const jobSelect = "-staged -lease -cursor -sourceEtag";
const progressFields = "active status mode scanStartedAt scanFinishedAt inspectedProducts inspectedVariants " +
  "inspectionErrors notModified activatedProducts activatedVariants leaseUntil createdAt updatedAt due " +
  "attempts scanError discoveryMethod discoverySkipped discoveryReasons expected discovered published " +
  "review imported skipped failed outOfScope existingOnly remaining activeOnly repaired previews updated " +
  "mrpVerified mrpMissing methodA methodB recovered duplicates stage issue verifyScope";
function router() {
  const r = express.Router();
  r.use(protect, adminOnly, limit);
  // A live poll must not recalculate prices, traverse product records or
  // retrieve source credentials, private drafts or the staged catalogue.
  r.get("/repair/progress", (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  }, handle(async (req) => {
    const id = req.query.source;
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id))
      throw bad("Select a saved brand connection.");
    const [source, latest] = await Promise.all([
      Connection.findById(id).select("configurationRevision paused lastStockSync nextRun platform verificationRequest lastGoodVerification").lean(),
      Job.findOne({ connection: id }).select(progressFields).sort({ _id: -1 }).lean(),
    ]);
    if (!source) throw Object.assign(Error("Connection not found."), { status: 404 });
    return {
      scan: snapshot(source, latest), verification: await verification.describe(source, latest),
      job: latest, revision: source.configurationRevision,
    };
  }));
  r.get("/automation", handle(async () => {
    const [catalogue, orders] = await Promise.all([
      require("../utils/partner/operators").overview(),
      require("../utils/partner/manualMonitor").summary(),
    ]);
    return { ...catalogue, orders };
  }));
  require("./catalogueDrafts")(r, handle, bad);
  require("./inventoryRoutes")(r, handle, bad);
  require("./pricingRoutes")(r, handle, bad);
  require("./repairRoutes")(r,handle,bad);
  require("./supplierPriceRoutes").admin(r, handle, bad);
  r.get(
    "/",
    handle(async () => ({
      sources: (await Connection.find().sort({ updatedAt: -1 }).limit(500)).map(
        publicConfig,
      ),
    })),
  );
  r.post(
    "/",
    handle(async (req) => {
      const input = req.body,
        origin = new URL(secureUrl(input.website)).origin;
      if (!input.supplier) {
        const choices = await Connection.find({ origin }).limit(2);
        if (choices.length !== 1)
          return {
            setupRequired: true,
            message: choices.length
              ? "Several suppliers serve this website. Choose the authorized supplier."
              : "This website has no saved supplier. Choose one and confirm the pricing settings below.",
          };
        const source = choices[0];
        if (source.paused)
          throw bad("Resume this connection before importing.");
        const job = await enqueue(source._id, "import", req.user._id);
        return { source: publicConfig(source), job: job._id };
      }
      if (!(await Supplier.exists({ _id: input.supplier })))
        throw bad("Choose an existing supplier.");
      if(input.mrpRequired===false)throw bad("Use a documented product rule in MRP automation.");
      const values = settings(input),
        feed = input.feed ? secureUrl(input.feed, origin) : "";
      const source = await Connection.findOneAndUpdate(
        { origin, supplier: input.supplier },
        {
          $setOnInsert: {
            awaitingPublication: input.importOnly === true,
            releaseWhenReady: input.importOnly !== true && values.autoPublish === true,
            repairEnabled:true,statusSales:input.statusSales===true && values.dispatchConfirmed===true,
            autoOffers: true, offerCollection:true, minBadge:1,
            priceMode: "smart99",
            ...(input.importOnly === true ? { interval: 5 } : {}),
            ...values,
            reservationUrl: input.reservationUrl
              ? secureUrl(input.reservationUrl, origin)
              : "",
            ...(input.confirmContent === true ? {
              cataloguePermission: { approvedBy:req.user._id, approvedAt:new Date(), supplier:input.supplier, origin }
            } : {}),
            configuredBy: req.user._id,
            name: plain(input.brand || new URL(origin).hostname),
            brand: plain(input.brand, 100),
            feed,
            platform: feed ? "feed" : "",
            ...(input.credential
              ? { credential: encrypt(String(input.credential), origin) }
              : {}),
          },
        },
        { upsert: true, returnDocument: "after", runValidators: true },
      );
      if (source.paused) throw bad("Resume this connection before importing.");
      const job = await enqueue(source._id, "import", req.user._id);
      return { source: publicConfig(source), job: job._id };
    }),
  );
  r.get(
    "/:id",
    handle(async (req) => {
      const s = await sourceFor(req.params.id);
      const [jobs, events, total, counts, failures, review] = await Promise.all([
        Job.find({ connection: s._id })
          .select(jobSelect)
          .sort({ _id: -1 })
          .limit(16)
          .lean(),
        Audit.find({ connection: s._id })
          .select("type createdAt message listing")
          .sort({ _id: -1 })
          .limit(40)
          .lean(),
        Listing.countDocuments({ connection: s._id }),
        Listing.aggregate([
          { $match: { connection: s._id } },
          {
            $lookup: {
              from: Product.collection.name,
              localField: "product",
              foreignField: "_id",
              as: "p",
              pipeline: [{ $project: { stock: 1, stockStatus:1, isActive: 1,availabilityOptions:1 } }],
            },
          },
          { $unwind: "$p" },
          {
            $group: {
              _id: null,
              active: { $sum: { $cond: ["$p.isActive", 1, 0] } },
              knownProfitListings: {
                $sum: {
                  $cond: [
                    {
                      $and: ["$p.isActive", { $eq:[{$size:{$ifNull:["$p.availabilityOptions",[]]}},0]}, { $isNumber: "$unitProfitPaise" }],
                    },
                    1,
                    0,
                  ],
                },
              },
              projectedInventoryProfitPaise: {
                $sum: {
                  $cond: [
                    {
                      $and: ["$p.isActive", { $eq:[{$size:{$ifNull:["$p.availabilityOptions",[]]}},0]}, { $isNumber: "$unitProfitPaise" }],
                    },
                    { $multiply: ["$unitProfitPaise", "$p.stock"] },
                    0,
                  ],
                },
              },
              outOfStock: {
                $sum: { $cond: [{ $eq: ["$p.stockStatus", "out-of-stock"] }, 1, 0] },
              },
            },
          },
        ]),
        Failure.countDocuments({ connection: s._id, open: true }),
        Listing.countDocuments({connection:s._id,problem:{$gt:""}}),
      ]);
      return {
        source: { ...publicConfig(s), logoCandidate: s.logoCandidate },
        scan: snapshot(s, jobs[0]), verification: await verification.describe(s, jobs[0]),
        jobs,
        events,
        total, review,
        failures,
        counts: counts[0] || { active: 0, outOfStock: 0 },
      };
    }),
  );
  r.patch(
    "/:id",
    handle(async (req) => {
      const s = await sourceFor(req.params.id),
        values = settings(req.body);
      if (!Number.isSafeInteger(req.body.revision) || req.body.revision !== s.configurationRevision)
        throw Object.assign(Error("Reload the changed connection before saving."), { status: 409 });
      if(s.mrpRequired && values.mrpRequired===false)throw bad("Use a documented product rule in MRP automation.");
      for (const [k, v] of Object.entries(
        require("./pricingRoutes").rules(s),
      )) {
        if (values[k] !== undefined && values[k] !== v)
          throw Object.assign(
            Error("Preview and confirm pricing changes in Pricing Automation."),
            { status: 409 },
          );
      }
      if (req.body.reservationUrl !== undefined)
        values.reservationUrl = req.body.reservationUrl
          ? secureUrl(req.body.reservationUrl, s.origin)
          : "";
      if (req.body.feed !== undefined) {
        const feed = req.body.feed ? secureUrl(req.body.feed, s.origin) : "";
        if (feed !== (s.feed || "")) {
          values.feed = feed;
          values.discoveredFeed = false;
          values.platform = feed ? "feed" : "";
        }
      }
      if (req.body.credential !== undefined)
        values.credential = req.body.credential
          ? encrypt(String(req.body.credential), s.origin)
          : "";
      if (req.body.webhookKey !== undefined) {
        if (req.body.webhookKey && String(req.body.webhookKey).length < 32)
          throw bad("Use at least 32 characters for a webhook secret.");
        values.webhookKey = req.body.webhookKey
          ? encrypt(String(req.body.webhookKey), s.origin)
          : "";
      }
      // Retire old pages and schedule the replacement in the same commit.
      // A stale worker can neither publish its page nor undo this edit.
      await mongoose.connection.transaction(async session => {
        const saved = await Connection.updateOne(
          { _id: s._id, configurationRevision: req.body.revision },
          {
            $set: { ...values, feedEtag: null, pendingSync: !!s.paused,
              ...(s.mrpDraft ? { "mrpDraft.check": "partial" } : {}) },
            $unset: { verificationRequest: 1 },
            $inc: { configurationRevision: 1 },
          },
          { runValidators: true, session },
        );
        if (!saved.modifiedCount)
          throw Object.assign(Error("Reload the changed connection before saving."), { status: 409 });
        await Job.updateOne({ connection: s._id, active: true }, { $set: {
          active: false, status: "cancelled", scanFinishedAt: new Date(), issue: "changed",
          staged: null, lease: null, leaseUntil: null, scanError: "Connection settings changed.",
        } }, { session });
        await Audit.create([{
          connection: s._id, actor: req.user._id, type: "configuration",
          message: "Partner configuration updated.",
        }], { session });
        const current = await Connection.findById(s._id).select("paused configurationRevision").session(session);
        if (!current.paused) await Job.create([{
          connection: s._id, mode: "import", active: true, status: "queued", due: new Date(),
          observedRevision: current.configurationRevision, createdBy: req.user._id,
        }], { session });
      });
      require("../utils/partner/queueWake").wake("inventory");
      return {};
    }),
  );
  r.post(
    "/:id/action",
    handle(async (req) => {
      const s = await sourceFor(req.params.id);
      const { action } = req.body;
      if (["pause", "resume", "cancel"].includes(action)) {
        await mongoose.connection.transaction(async (session) => {
          if (action === "pause" || action === "resume")
            await Connection.updateOne(
              { _id: s._id },
              {
                $set: {
                  paused: action === "pause",
                  nextRun: action === "resume" ? new Date() : null,
                },
              },
              { session },
            );
          const change =
            action === "pause"
              ? { status: "paused" }
              : action === "cancel"
                ? { active: false, status: "cancelled", staged: null, scanFinishedAt: new Date() }
                : { status: "queued", due: new Date() };
          await Job.updateOne(
            {
              connection: s._id,
              active: true,
              ...(action === "resume" ? { status: "paused" } : {}),
            },
            { $set: { ...change, lease: null, leaseUntil: null } },
            { session },
          );
          if (action === "cancel")
            await Connection.updateOne(
              { _id: s._id },
              {
                $unset: { verificationRequest: 1 },
                $set: {
                  nextRun:
                    s.interval && !s.paused
                      ? require("../utils/partner/inventory").nextRun(
                          s.interval,
                        )
                      : null,
                },
              },
              { session },
            );
          await Audit.create(
            [{ connection: s._id, actor: req.user._id, type: action }],
            { session },
          );
        });
      } else if (["import", "sync", "retry"].includes(action)) {
        if (s.paused) throw bad("Resume the connection first.");
        if (action === "retry") return verification.request(
          { source: String(s._id), revision: s.configurationRevision }, req.user._id, bad, "retry");
        await enqueue(s._id, action, req.user._id);
      } else throw bad("Unknown action.");
      return {};
    }),
  );
  r.post(
    "/:id/approve-logo",
    handle(async (req) => {
      const s = await sourceFor(req.params.id);
      if (!s.logoCandidate)
        throw bad("No logo candidate. Upload artwork in Brands.");
      const logos = require("../utils/brandLogos");
      const key = require("../utils/brandIdentity").brandKey(s.brand || s.name);
      const record = (await logos.catalogueBrands(true)).find(
        (row) => row.key === key,
      );
      if (!record)
        throw bad("Publish a validated product for this brand first.");
      await logos.saveBrand(
        key,
        {
          revision: record.revision,
          website: s.origin,
          artwork: s.logoCandidate,
        },
        req.user,
      );
      await Audit.create({
        connection: s._id,
        type: "logo-approved",
        actor: req.user._id,
      });
      return {};
    }),
  );
  r.get(
    "/:id/report",
    handle(async (req) => {
      const s = await sourceFor(req.params.id);
      const days = req.query.period === "weekly" ? 7 : 1;
      const since = new Date(Date.now() - days * 86400000);
      return {
        since,
        counts: await Audit.aggregate([
          { $match: { connection: s._id, createdAt: { $gte: since } } },
          { $group: { _id: "$type", count: { $sum: 1 } } },
        ]),
      };
    }),
  );
  r.get(
    "/:id/failures",
    handle(async (req) => {
      const source = await sourceFor(req.params.id);
      const rows = await Failure.find({
        connection: source._id,
        open: true,
        ...(req.query.after ? { _id: { $gt: req.query.after } } : {}),
      })
        .sort({ _id: 1 })
        .limit(50)
        .select("identity message")
        .lean();
      return { rows };
    }),
  );
  r.get(
    "/:id/products",
    handle(async (req) => {
      const s = await sourceFor(req.params.id);
      const rows = await Listing.find({
        connection: s._id,
        ...(req.query.after ? { _id: { $gt: req.query.after } } : {}),
      })
        .sort({ _id: 1 })
        .limit(50)
        .select(
          "problem source.name source.sourcePrice source.supplierCost unitProfitPaise overrides applied.fields.price product canonical lastVerified discontinued",
        )
        .lean();
      return {
        rows: rows.map((row) => ({
          ...row,
          estimatedProfitPaise: row.unitProfitPaise ?? null,
        })),
      };
    }),
  );
  r.patch(
    "/:id/products/:listing",
    handle(async (req) => {
      const s = await sourceFor(req.params.id),
        row = await Listing.findOne({
          _id: req.params.listing,
          connection: s._id,
        });
      if (!row) throw bad("Unknown listing.");
      const { price, unpublish, expenses } = req.body;
      if (price != null)
        quote({ sourcePrice: 1, currency: "INR", override: price });
      if (expenses)
        for (const key of ["supplierCost", "gatewayCharges", "shipping", "tax"])
          if (expenses[key] != null)
            estimateProfit(0, {
              supplierCost: 0,
              gatewayCharges: 0,
              shipping: 0,
              tax: 0,
              [key]: expenses[key],
            });
      row.overrides = {
        ...row.overrides,
        ...(price !== undefined ? { price } : {}),
        ...(typeof unpublish === "boolean" ? { unpublish } : {}),
        ...(expenses ? { expenses } : {}),
      };
      row.unitProfitPaise = require("../utils/partner/pricing").listingProfit(
        row.applied?.fields?.price || 0,
        row.source,
        row.overrides,
      );
      await row.save();
      if (unpublish === true && row.product)
        await Product.updateOne({_id:row.product,partnerListing:row._id},{$set:{isActive:false,catalogueOnly:false}});
      await Audit.create({
        connection: s._id,
        listing: row._id,
        type: "override",
        actor: req.user._id,
      });
      if (!s.paused) await enqueue(s._id, "import", req.user._id);
      return {};
    }),
  );
  r.post(
    "/:id/unpublish",
    handle(async (req) => {
      const s = await sourceFor(req.params.id);
      if (!s.paused)
        throw bad("Pause the connection before bulk unpublishing.");
      await mongoose.connection.transaction(async (session) => {
        const cursor = Listing.find({
          connection: s._id,
          product: { $exists: true },
        })
          .select("product")
          .session(session)
          .cursor();
        for await (const row of cursor)
          await Product.updateOne(
            { _id: row.product, partnerListing: row._id },
            { $set: { isActive: false, catalogueOnly: false } },
            { session },
          );
        await Listing.updateMany(
          { connection: s._id },
          { $set: { "overrides.unpublish": true } },
          { session },
        );
        await Audit.create(
          [{ connection: s._id, type: "bulk-unpublish", actor: req.user._id }],
          { session },
        );
      });
      return {};
    }),
  );
  r.post(
    "/:id/rollback/:event",
    handle(async (req) => {
      const s = await sourceFor(req.params.id);
      if (!s.paused) throw bad("Pause the connection before rollback.");
      await mongoose.connection.transaction(async (session) => {
        const event = await Audit.findOne({
          _id: req.params.event,
          connection: s._id,
          type: { $in: ["updated", "imported"] },
        }).session(session);
        if (!event) throw bad("Choose a product change.");
        const row = await Listing.findById(event.listing).session(session);
        const p = await Product.findById(row.product).session(session);
        for (const key of Object.keys(event.after))
          if (
            JSON.stringify(p.get(key) ?? null) !==
            JSON.stringify(event.after[key] ?? null)
          )
            throw bad(
              "Product changed subsequently. Review the later revision.",
            );
        if (event.before) p.set(event.before);
        else { p.isActive = false; p.catalogueOnly = false; }
        await p.save({ session });
        await Audit.create(
          [
            {
              connection: s._id,
              listing: row._id,
              type: "rollback",
              message: String(event._id),
              actor: req.user._id,
            },
          ],
          { session },
        );
      });
      return {};
    }),
  );
  return r;
}
function webhook() {
  return [
    limit,
    express.raw({ type: "application/json", limit: "64kb" }),
    handle(async (req) => {
      const source = await Connection.findById(req.params.id).select(
        "+webhookKey",
      );
      const stamp = Number(req.headers["x-partner-timestamp"]);
      if (
        !source?.webhookKey ||
        !Buffer.isBuffer(req.body) ||
        !Number.isSafeInteger(stamp) ||
        Math.abs(Date.now() / 1000 - stamp) > 300
      )
        throw Object.assign(Error("Invalid signature."), { status: 401 });
      const expected = crypto
        .createHmac("sha256", decrypt(source.webhookKey, source.origin))
        .update(String(stamp) + ".")
        .update(req.body)
        .digest();
      const sig = String(req.headers["x-partner-signature"] || "");
      if (
        !/^[a-f0-9]{64}$/.test(sig) ||
        !crypto.timingSafeEqual(expected, Buffer.from(sig, "hex"))
      )
        throw Object.assign(Error("Invalid signature."), { status: 401 });
      if (!source.paused) {
        try {
          await mongoose.connection.transaction(async (session) => {
            await Receipt.create(
              [
                {
                  connection: source._id,
                  digest: sig,
                  expires: new Date(Date.now() + 600000),
                },
              ],
              { session },
            );
            await Connection.updateOne(
              { _id: source._id, paused: { $ne: true } },
              {
                $set: {
                  pendingSync: true,
                  feedEtag: null,
                  nextRun: new Date(),
                },
              },
              { session },
            );
          });
        } catch (error) {
          if (error.code !== 11000) throw error;
        }
      }
      return {};
    }),
  ];
}
module.exports = { router, webhook, settings };
