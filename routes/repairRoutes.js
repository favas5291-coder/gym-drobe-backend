"use strict";
const mongoose = require("mongoose");
const { createHash } = require("node:crypto");
const { Connection, Listing, Job, Audit } = require("../models/PartnerImport");

const Supplier = require("../models/Supplier");
const { normalized, plain } = require("../utils/partner/product");
const { rules } = require("./pricingRoutes");
const { readySupplier } = require("../utils/partner/worker");

async function plan(req, bad, session = null) {
  const body = req.body;
  const source = await Connection.findById(body.source).session(session).lean();
  if (!source) throw bad("Select an existing connection.");
  const settings = {
    repairEnabled: true,
    ...(body.inr === true ? { currency: "INR" } : {}),
    statusSales: body.statusSales === true,
    dispatchConfirmed: body.dispatchConfirmed === true,

    autoPublish: body.autoPublish !== false,
    importNew: body.importNew !== false,
    syncStock: body.syncStock !== false,
    syncPrice: body.syncPrice !== false,
    ...(body.smart99 === true
      ? {
          priceMode: "smart99",
          pricingBasis: "retail",
          autoOffers: true,
          offerCollection: true,
        }
      : {}),
    verifiedMrps: { ...source.verifiedMrps },
  };
  if (
    settings.statusSales &&
    (source.platform !== "shopify" || !settings.dispatchConfirmed)
  )
    throw bad(
      "Single-unit verification requires Shopify and confirmed dispatch.",
    );
  const supplier = await Supplier.findById(source.supplier)
    .select("+marketplaceAccount name")
    .session(session)
    .lean();
  const ready = await readySupplier(source.supplier, session);
  const supplied = new Set();
  for (const line of String(body.mrps || "")
    .split(/\r?\n/)
    .filter((l) => l.trim())) {
    const match = /^([pv]_\d{1,24})\s*,\s*(\d{1,8}(?:\.\d{1,2})?)$/.exec(
      line.trim(),
    );
    if (!match || Number(match[2]) <= 0 || supplied.has(match[1]))
      throw bad(
        "Enter unique product or variant keys with a verified positive MRP in rupees.",
      );
    supplied.add(match[1]);
    settings.verifiedMrps[match[1]] = Number(match[2]);
  }
  const target = { ...source, ...settings };
  const rows = [],
    reasons = Object.create(null);
  const hash = createHash("sha256").update(
    JSON.stringify([
      req.user._id,
      source._id,
      source.configurationRevision,
      settings,
      ready,
    ]),
  );
  const cursor = Listing.find({ connection: source._id })
    .sort({ _id: 1 })
    .session(session)
    .populate({
      path: "product",
      select: "price isActive +partnerListing",
      options: { session },
      retainNullValues: true,
      transform: (doc, id) => doc || { _id: id, missing: true },
    })
    .lean()
    .cursor({ batchSize: 100 });
  for await (const row of cursor) {
    const raw = row.prepared?.raw || row.source || {},
      issues = [];
    const key = "p_" + row.externalId;
    supplied.delete(key);
    const variants = (Array.isArray(raw.variants) ? raw.variants : [raw]).map(
      (v) => {
        const id = "v_" + v.id;
        supplied.delete(id);
        return {
          key: id,
          sku: plain(v.sku),
          option: [v.color, v.size].filter(Boolean).join(" "),
          source: v.sourcePrice ?? raw.sourcePrice,
          mrp:
            v.mrp ??
            raw.mrp ??
            settings.verifiedMrps[id] ??
            settings.verifiedMrps[key],
        };
      },
    );
    const result = {
      key,
      listingId: String(row._id),
      brand: plain(raw.brand || source.brand || source.name),
      published: row.product?.isActive === true,
      productId: row.product?._id,
      held: !!row.publicationHold,
      variants,
      name: plain(raw.name || row.externalId),
      url: row.canonical,
      previous: row.problem,
      issues,
      stock: row.inventory?.state || "unknown",
    };
    const product = row.product;
    if (product) result.current = product.price;
    if (row.verificationError) result.warning = plain(row.verificationError);

    if (source.platform === "shopify" && !target.currency)
      issues.push("Confirm INR pricing");
    if (raw.discontinued && !row.discontinued)
      issues.push("Publication protected");
    if (!row.product && !row.problem && row.lastSeen)
      issues.push("Review existing listing");
    if (
      row.discontinued ||
      row.overrides?.unpublish ||
      (row.applied?.everPublished && !product?.isActive)
    )
      issues.push("Publication protected");
    if (
      (row.product && String(product?.partnerListing) !== String(row._id)) ||
      /existing editor listing/.test(row.problem || "")
    )
      issues.push("Review existing listing");
    if (!ready) issues.push("Verify supplier and enable direct dispatch");
    if (!raw.inventoryUrl) issues.push("Connect inventory endpoint");
    if (
      !(source.platform === "shopify"
        ? settings.dispatchConfirmed
        : raw.fulfillmentReady)
    )
      issues.push("Confirm supplier dispatch");
    if (
      supplier?.marketplaceAccount &&
      (raw.variants || [raw]).some(
        (v) => (v.supplierCost ?? raw.supplierCost) == null,
      )
    )
      issues.push("Supply approved supplier costs");
    if (supplier?.marketplaceAccount && !raw.commercialDetails)
      issues.push("Supply marketplace agreement and costs");
    try {
      const { fields } = normalized(
        body.inr && !raw.currency ? { ...raw, currency: "INR" } : raw,
        target,
        row.overrides,
      );
      result.category = fields.category;
      result.gender = fields.gender;
      result.image = fields.image;
      result.price = fields.price;
      fields.variantPrices.forEach((v, i) => {
        variants[i].price = v.customerUnitAmount / 100;
        variants[i].mrp =
          v.mrpUnitAmount == null ? null : v.mrpUnitAmount / 100;
        variants[i].discount = v.comparison?.percent;
        const option = raw.variants?.[i] || raw;
        variants[i].availability =
          option.availability === false
            ? false
            : option.stock != null
              ? Number(option.stock) > 0
              : option.availability;
        variants[i].quantity = option.stock ?? null;
        variants[i].option = [v.color, v.size].filter(Boolean).join(" ");
      });

      if (fields.availabilityOptions?.length && supplier?.marketplaceAccount)
        issues.push("Marketplace requires exact quantities");
    } catch (e) {
      issues.push(
        /Ambiguous/.test(e.message) && source.platform === "shopify"
          ? "Refresh original variant labels on rescan"
          : plain(e.message),
      );
    }
    if (
      source.platform === "shopify" &&
      !settings.statusSales &&
      raw.variants?.some?.(
        (v) => typeof v.availability === "boolean" && v.stock == null,
      )
    )
      issues.push("Confirm one-unit fulfilment or provide counts");
    if (source.mrpRequired && variants.some((v) => v.mrp == null))
      issues.push("Supply verified MRP");
    for (const issue of issues) reasons[issue] = (reasons[issue] || 0) + 1;
    rows.push(result);
    // Routine background scans change __v even if commercial terms are identical.
    hash.update(JSON.stringify([row._id, product, result, row.overrides, raw]));
  }
  if (supplied.size) throw bad("Unrecognized MRP key: " + [...supplied][0]);
  return {
    source,
    settings,
    preview: {
      rows,
      reasons,
      published: rows.filter((r) => r.published).length,
      candidates: rows.filter((r) => !r.published && !r.issues.length).length,
      supplier: supplier?.name,
      ready,
      token: hash.digest("hex"),
      eligible: rows.filter((r) => !r.issues.length).length,
    },
  };
}
module.exports = (r, handle, bad) => {
  r.post(
    "/repair/prepare",
    handle(async (req) => {
      const source = await Connection.findById(req.body.source);
      if (!source || source.paused)
        throw bad("Choose a connected, running brand.");
      const job = await require("../utils/partner/worker").enqueue(
        source._id,
        "prepare",
        req.user._id,
      );
      if (job.mode !== "prepare")
        throw bad("A scan is running. Wait for it to finish.");
      return { job: job._id };
    }),
  );
  r.post(
    "/repair/preview",
    handle(async (req) => (await plan(req, bad)).preview),
  );
  r.post(
    "/repair/apply",
    handle(async (req) => {
      if (req.body.confirm !== true) throw bad("Confirm the preview first.");
      let jobId;
      await mongoose.connection.transaction(async (session) => {
        const { source, settings, preview } = await plan(req, bad, session);
        if (
          source.paused ||
          (await Job.exists({ connection: source._id, active: true }).session(
            session,
          ))
        )
          throw bad(
            "Resume the connection or wait for the current scan to finish.",
          );
        if (preview.token !== req.body.token)
          throw bad("The catalogue or settings changed. Preview again.");
        if (req.body.publish === true) {
          const eligible = preview.rows.filter(
            (row) => !row.published && !row.issues.length,
          );
          const picked = req.body.selected;
          if (
            picked !== undefined &&
            (!Array.isArray(picked) ||
              !picked.every((k) => typeof k === "string"))
          )
            throw bad("Choose products from the preview.");
          const keys = new Set(picked ?? eligible.map((row) => row.key));
          const chosen = eligible.filter((row) => keys.has(row.key));
          if (!chosen.length || chosen.length !== keys.size)
            throw bad(
              "No matching eligible products. Review the remaining issues.",
            );
          if (
            picked &&
            preview.published &&
            ((req.body.smart99 &&
              (source.priceMode !== "smart99" ||
                source.pricingBasis !== "retail")) ||
              req.body.mrps?.trim())
          )
            throw bad(
              "Approve brand-wide price changes separately before selecting individual products.",
            );
          const filter = {
            connection: source._id,
            _id: {
              $in: preview.rows
                .filter((r) => !r.published)
                .map((r) => r.listingId),
            },
          };
          await Listing.updateMany(
            filter,
            { $set: { publicationHold: true } },
            { session },
          );
          await Listing.updateMany(
            {
              connection: source._id,
              _id: { $in: chosen.map((r) => r.listingId) },
            },
            { $set: { publicationHold: false } },
            { session },
          );
          const [job] = await Job.create(
            [
              {
                connection: source._id,
                mode: "publish",
                status: "queued",
                active: true,
                due: new Date(),
                createdBy: req.user._id,
              },
            ],
            { session },
          );
          jobId = job._id;
        }
        const update = await Connection.updateOne(
          {
            _id: source._id,
            configurationRevision: source.configurationRevision,
          },
          {
            $set: {
              ...settings,
              previousPricing: rules(source),
              feedEtag: null,
              nextRun: jobId ? null : new Date(),
            },
            $inc: { configurationRevision: 1 },
          },
          { session, runValidators: true },
        );
        if (!update.modifiedCount)
          throw bad("Settings changed. Reload the preview.");
        await Audit.create(
          [
            {
              connection: source._id,
              actor: req.user._id,
              type: "repair",
              message: "Approved rescan · " + preview.eligible + " candidates",
              before: rules(source),
              after: settings,
            },
          ],
          { session },
        );
      });
      return { scheduled: true, job: jobId };
    }),
  );
};
