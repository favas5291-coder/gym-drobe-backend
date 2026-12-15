"use strict";
const mongoose = require("mongoose");
const { createHash } = require("node:crypto");
const { Connection, Listing, Job, Audit } = require("../models/PartnerImport");
const { offerQuote, quote, hundredths } = require("../utils/partner/pricing");
const { enqueue } = require("../utils/partner/worker");
const rules = (c) => ({
  autoOffers: c.autoOffers === true,
  offerCollection: c.offerCollection !== false,
  minBadge: c.minBadge ?? 1,
  priceMode: c.priceMode || "percentage",
  fixedAmount: c.fixedAmount ?? 99,
  pricingBasis: c.pricingBasis || "retail",
  markup: c.markup ?? 10,
  rounding: c.rounding || "paise",
  syncPrice: c.syncPrice !== false,
});
function policy(input, bad) {
  const rule = rules(input);
  if (
    !Number.isInteger(rule.minBadge) ||
    rule.minBadge < 0 ||
    rule.minBadge > 100
  )
    throw bad("Choose a badge threshold from 0 to 100.");
  if (
    !["retail", "supplierCost"].includes(rule.pricingBasis) ||
    typeof input.syncPrice !== "boolean"
  )
    throw bad("Choose a price basis and automatic sync setting.");
  try {
    hundredths(rule.fixedAmount, "fixed markup", 10000000000);
    hundredths(rule.markup, "percentage", 100000);
    quote({
      ...rule,
      sourcePrice: 1,
      currency: "INR",
      override: rule.priceMode === "manual" ? 1 : null,
    });
  } catch (e) {
    throw bad(e.message);
  }
  return {
    ...rule,
    fixedAmount: Number(rule.fixedAmount),
    markup: Number(rule.markup),
  };
}
function previewListing(row, c, target) {
  let raw = row.source || {};
  const issues = new Set();
  try { if(c.repairEnabled)raw=require("../utils/partner/mrp").resolve(raw,c); }
  catch {issues.add("Review conflicting MRP evidence");}
  const
    p = row.product,
    applied = row.applied?.fields;
  const override =
    row.overrides?.price != null ||
    (!p && !row.problem && !row.discontinued) ||
    Boolean(
      p &&
      applied &&
      ["price", "discount", "variantPrices"].some(
        (k) => JSON.stringify(p[k]) !== JSON.stringify(applied[k]),
      ),
    );
  const variants = Array.isArray(raw.variants) ? raw.variants : [raw];
  if (!variants.length) issues.add("Missing variants");
  if (
    c.lastError ||
    !c.lastSuccess ||
    Date.now() - c.lastSuccess > Math.max(c.interval || 1440, 15) * 120000
  )
    issues.add("Source needs verification");
  if (row.discontinued) issues.add("Discontinued");
  if (row.verificationError) issues.add(row.verificationError);
  if (row.problem) issues.add(row.problem);
  const options = variants.map((v) => {
    const size = String(v?.size || ""),
      color = String(v?.color || "");
    const current =
      p?.variantPrices?.find((x) => x.size === size && x.color === color)
        ?.customerUnitAmount ?? (p ? Math.round(p.price * 100) : null);
    const info = {
      size,
      color,
      current,
      retail: v?.sourcePrice ?? raw.sourcePrice ?? null,
      mrp: v?.mrp ?? raw.mrp ?? null,
    };
    try {
      if (c.mrpRequired && !require("../utils/partner/mrp").exempt(c,raw) && info.mrp == null) issues.add("Verified MRP missing");
      const q = offerQuote(raw, v, { ...c, ...target }, row.overrides);
      const proposed =
        (override || !target.syncPrice) && p ? current : q.sellingPaise;
      if (q.profitPaise != null && q.profitPaise <= 0)
        issues.add("No positive estimated net profit");
      if (current > 0 && Math.abs(proposed - current) / current >= 0.25)
        issues.add("Price change of 25% or more");
      const comparison = require("../utils/partner/offers").comparison(
        raw,
        v,
        target,
        proposed,
      );
      return {
        ...info,
        ...q,
        proposed,
        comparison,
        regularPrice:
          v?.regularPrice ?? (v?.sourcePrice == null ? raw.regularPrice : null),
      };
    } catch (e) {
      issues.add(e.message);
      return info;
    }
  });
  return {
    id: row._id,
    brand: c.name,
    name: raw.name || row.externalId,
    mode: rules(c).priceMode,
    override,
    issues: [...issues],
    options,
  };
}
async function preview(input, bad) {
  if (input.source && !mongoose.isObjectIdOrHexString(input.source))
    throw bad("Choose one valid brand.");
  const selection = input.source ? { _id: input.source } : {};
  const sources = await Connection.find(selection).sort({ _id: 1 }).lean();
  if (!sources.length) throw bad("Connect a brand first.");
  const proposed =
    input.action === "restore" ? null : policy(input.rule || {}, bad);
  const digest = createHash("sha256");
  const targets = new Map();
  for (const c of sources) {
    const target =
      input.action === "restore"
        ? c.previousPricing
        : input.action === "offers"
          ? {
              ...rules(c),
              autoOffers: proposed.autoOffers,
              offerCollection: proposed.offerCollection,
              minBadge: proposed.minBadge,
            }
          : {
              ...proposed,
              ...(input.rule.autoOffers === undefined
                ? {
                    autoOffers: c.autoOffers === true,
                    offerCollection: c.offerCollection !== false,
                    minBadge: c.minBadge ?? 1,
                  }
                : {}),
            };
    if (!target)
      throw bad("No previous rule for this selection. Choose a single brand.");
    targets.set(String(c._id), { c, target });
    digest.update(
      JSON.stringify([
        c._id,
        c.configurationRevision,
        c.paused,
        rules(c),
        target,
      ]),
    );
  }
  const totals = {
    comparisons: 0,
    badges: 0,
    missingReference: 0,
    products: 0,
    automatic: 0,
    manual: 0,
    smart99: 0,
    percentage: 0,
    increases: 0,
    reductions: 0,
    review: 0,
    aboveMRP: 0,
    protected: 0,
    eligible: 0,
    missingPrice: 0,
    stale: 0,
  };
  let sum = 0,
    n = 0,
    profit = 0,
    profitN = 0;
  const rows = [];
  for(const {c} of targets.values())await require("../utils/partner/mrpFeed").attach(c);
  const cursor = Listing.find({
    connection: { $in: sources.map((c) => c._id) },
  })
    .sort({ _id: 1 })
    .select(
      "connection product source.name source.id source.url source.inventoryUrl source.pageMrp source.sku source.barcode source.gtin source.ean source.description source.mrpEvidence source.regularPrice source.saleStart source.saleEnd source.variants source.currency source.mrp source.supplierCost source.sourcePrice externalId problem verificationError discontinued overrides applied.fields.price applied.fields.discount applied.fields.variantPrices",
    )
    .populate("product", "price discount variantPrices")
    .lean()
    .cursor({ batchSize: 100 });
  for await (const listing of cursor) {
    const { c, target } = targets.get(String(listing.connection));
    const row = previewListing(listing, c, target);
    digest.update(JSON.stringify(row));
    rows.push(row);
    totals.products++;
    if (!row.options.some((o) => o.regularPrice)) totals.missingReference++;
    if (!row.issues.length && !row.override && target.syncPrice) {
      if (row.options.some((o) => o.comparison)) totals.comparisons++;
      if (row.options.some((o) => o.comparison?.badge)) totals.badges++;
    }
    if (row.override) totals.protected++;
    if (row.override || row.mode === "manual") totals.manual++;
    else {
      totals.automatic++;
      if (row.mode === "smart99" || row.mode === "percentage")
        totals[row.mode]++;
    }
    if (row.issues.length) totals.review++;
    else if (!row.override) totals.eligible++;
    if (row.issues.some((s) => s.includes("exceeds the supplied MRP")))
      totals.aboveMRP++;
    if (row.issues.includes("Source needs verification")) totals.stale++;
    if (row.options.some((o) => o.current == null)) totals.missingPrice++;
    if (row.options.some((o) => o.current != null && o.proposed > o.current))
      totals.increases++;
    if (
      row.options.some(
        (o) =>
          o.current != null && o.proposed != null && o.proposed < o.current,
      )
    )
      totals.reductions++;
    for (const o of row.options) {
      if (o.markupPaise != null && !row.override) {
        sum += o.markupPaise;
        n++;
      }
      if (o.profitPaise != null && !row.override) {
        profit += o.profitPaise;
        profitN++;
      }
    }
  }
  const start = new Date(
    Math.floor((Date.now() + 19800000) / 86400000) * 86400000 - 19800000,
  );
  const where = {
    connection: { $in: sources.map((c) => c._id) },
    createdAt: { $gte: start },
  };
  totals.updatedToday = (
    await Audit.distinct("listing", {
      ...where,
      type: "updated",
      $expr: { $ne: ["$before.variantPrices", "$after.variantPrices"] },
    })
  ).length;
  totals.failed = await Job.countDocuments({
    connection: where.connection,
    updatedAt: where.createdAt,
    $or: [
      { failed: { $gt: 0 } },
      { status: { $in: ["partial", "connection-required"] } },
    ],
  });
  return {
    targets,
    preview: {
      totals,
      rows,
      averageMarkup: n ? Math.round(sum / n) : null,
      averageProfit: profitN ? Math.round(profit / profitN) : null,
      token: digest.digest("hex"),
      rules: [...targets.values()].map(({ c, target }) => ({
        brand: c.name,
        before: rules(c),
        after: target,
      })),
    },
  };
}
module.exports = function pricingRoutes(r, handle, bad) {
  r.get(
    "/pricing/evidence/:listing",
    (req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      next();
    },
    handle(async (req) => {
      if (!mongoose.isObjectIdOrHexString(req.params.listing))
        throw bad("Choose a valid product listing.");
      const row = await Listing.findById(req.params.listing)
        .select("connection source externalId canonical lastVerified verificationError")
        .lean();
      if (!row) throw bad("Product listing no longer available.");
      const source = await Connection.findById(row.connection)
        .select("origin currency platform interval mrpPolicy verifiedMrps")
        .lean();
      if (!source) throw bad("Brand connection no longer available.");
      // No job or draft. Read only the saved supplier book, if still fresh.
      await require("../utils/partner/mrpFeed").attach(source);
      return require("../utils/partner/evidenceLog").report(row, source);
    }),
  );
  r.post(
    "/pricing/preview",
    handle(async (req) => (await preview(req.body, bad)).preview),
  );
  r.post(
    "/pricing/apply",
    handle(async (req) => {
      const { targets, preview: plan } = await preview(req.body, bad);
      if (req.body.confirm !== true || req.body.token !== plan.token)
        throw bad(
          "Prices or settings changed. Preview again before confirming.",
        );
      await mongoose.connection.transaction(async (session) => {
        for (const { c, target } of targets.values()) {
          if (
            await Job.exists({ connection: c._id, active: true }).session(
              session,
            )
          )
            throw bad("A scan is in progress. Preview after it finishes.");
          const update = await Connection.updateOne(
            { _id: c._id, configurationRevision: c.configurationRevision },
            {
              $set: {
                ...target,
                previousPricing: rules(c),
                feedEtag: null,
                nextRun: c.paused ? null : new Date(),
              },
              $inc: { configurationRevision: 1 },
            },
            { session },
          );
          if (!update.modifiedCount) throw bad("Reload changed settings.");
          await Audit.create(
            [
              {
                connection: c._id,
                actor: req.user._id,
                type: "pricing-rule",
                message: c.name,
                before: rules(c),
                after: target,
              },
            ],
            { session },
          );
        }
      });
      return { count: targets.size };
    }),
  );
  r.post(
    "/pricing/sync",
    handle(async (req) => {
      if (req.body.source && !mongoose.isObjectIdOrHexString(req.body.source))
        throw bad("Choose one valid brand.");
      let count = 0;
      for (const c of await Connection.find({
        paused: { $ne: true },
        syncPrice: true,
        ...(req.body.source ? { _id: req.body.source } : {}),
      }).select("_id")) {
        await Connection.updateOne({ _id: c._id }, { $unset: { feedEtag: 1 } });
        await enqueue(c._id, "sync", req.user._id);
        count++;
      }
      return { count };
    }),
  );
  r.get(
    "/pricing/history",
    handle(async (req) => ({
      events: await Audit.find({
        ...(req.query.source ? { connection: req.query.source } : {}),
        type: {
          $in: [
            "pricing-rule",
            "imported",
            "updated",
            "override",
            "manual-price",
            "margin-warning",
            "large-price-change",
          ],
        },
        ...(req.query.after ? { _id: { $lt: req.query.after } } : {}),
      })
        .sort({ _id: -1 })
        .limit(50)
        .select(
          "type message createdAt before.price after.price before.priceMode after.priceMode before.variantPrices after.variantPrices",
        )
        .lean(),
    })),
  );
};
module.exports.rules = rules;
module.exports.previewListing = previewListing;
