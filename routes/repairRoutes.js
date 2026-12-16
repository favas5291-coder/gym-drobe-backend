"use strict";
const mrp = require("../utils/partner/mrp");
const publication = require("../utils/partner/publication");
const activation = require("../utils/partner/activation");
const feed = require("../utils/partner/mrpFeed");
const projection = require("../utils/partner/repairPreview");
const mongoose = require("mongoose");
const { createHash } = require("node:crypto");
const { Connection, Listing, Job, Audit, Failure } = require("../models/PartnerImport");

const Supplier = require("../models/Supplier");
const { normalized, plain } = require("../utils/partner/product");
const { rules } = require("./pricingRoutes");
const { readySupplier } = require("../utils/partner/worker");

async function plan(req, bad, session = null) {
  const body = req.body;
  const source = await Connection.findById(body.source).session(session).lean();
  if (!source) throw bad("Select an existing connection.");
  const flag = (key, fallback) => {
    if (body[key] !== undefined && typeof body[key] !== "boolean")
      throw bad("Choose a valid supplier setting.");
    return body[key] ?? source[key] ?? fallback;
  };
  const autoPublish = flag("autoPublish", false);
  const settings = {
    repairEnabled: true,
    ...(source.mrpDraft || source.mrpPolicy
      ? { mrpPolicy: source.mrpDraft || source.mrpPolicy }
      : {}),
    ...(body.inr === true ? { currency: "INR" } : {}),
    statusSales: flag("statusSales", false),
    dispatchConfirmed: flag("dispatchConfirmed", false),

    autoPublish,
    releaseWhenReady: autoPublish && flag("releaseWhenReady", false),
    ceilingProfit: source.ceilingProfit ?? null,
    importNew: flag("importNew", true),
    syncStock: flag("syncStock", true),
    syncPrice: flag("syncPrice", true),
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
  if (body.ceilingProfit !== undefined) {
    try {
      settings.ceilingProfit =
        body.ceilingProfit === "" || body.ceilingProfit == null
          ? null
          : require("../utils/partner/pricing").hundredths(
              body.ceilingProfit,
              "minimum profit",
              1e10,
            ) / 100;
    } catch (e) {
      throw bad(e.message);
    }
  }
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
  const uploadMatches = new Map();
  const supplied = new Set();
  for (const line of String(body.mrps || "")
    .split(/\r?\n/)
    .filter((l) => l.trim())) {
    const match =
      /^([pv]_[A-Za-z0-9_:/-]{1,180})\s*,\s*(\d{1,8}(?:\.\d{1,2})?)$/.exec(
        line.trim(),
      );
    if (
      !match ||
      match[1] === "v_undefined" ||
      Number(match[2]) <= 0 ||
      supplied.has(match[1])
    )
      throw bad(
        "Enter unique product or variant keys with a verified positive MRP in rupees.",
      );
    supplied.add(match[1]);
    uploadMatches.set(match[1], 0);
    settings.verifiedMrps[match[1]] = Number(match[2]);
  }
  const target = { ...source, ...settings };
  await feed.attach(target, { session });
  // Keep the applied feed separate from any draft under review. The report
  // is read-only and does not participate in publication authorization.
  let live, applied, failed;
  if (!session) {
    applied = { ...source };
    if (source.mrpPolicy?.mode === "feed") {
      if (!source.mrpDraft) {
        applied.mrpBook = target.mrpBook;
        applied.mrpCheckedAt = target.mrpCheckedAt;
      }
      else await feed.attach(applied);
    }
    failed = new Set(await Failure.distinct("identity", { connection: source._id, open: true }));
    live = require("../utils/partner/salesReadiness").start(applied);
  }
  const totals = {
    verified: 0,
    missing: 0,
    exempt: 0,
    compared: 0,
    priced: 0,
    variants: 0,
    verifiedVariants: 0,
    missingVariants: 0,
    shoppableVariants: 0,
    compareVariants: 0,
  };

  const pending = source.mrpDraft && source.mrpDraft.check !== "complete";
  const expired =
    target.mrpPolicy?.mode &&
    target.mrpPolicy.mode !== "auto" &&
    !mrp.current(target.mrpPolicy);
  const unavailable = target.mrpPolicy?.mode === "feed" && !target.mrpBook;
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
      select:
        "price isActive catalogueOnly delivery.available previewStatus.pending stockStatus stock variants availabilityOptions.color availabilityOptions.size availabilityOptions.available availabilityOptions.remaining variantPrices.size variantPrices.color variantPrices.customerUnitAmount +partnerListing +partnerArchived",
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
        const id = "v_" + (raw.variants ? v.id : undefined);
        if (raw.variants && v.id != null && uploadMatches.has(id)) {
          supplied.delete(id);
          uploadMatches.set(id, uploadMatches.get(id) + 1);
        }
        return {
          key: id,
          sku: plain(v.sku),
          barcode: plain(v.barcode ?? v.gtin ?? v.ean),
          option: [v.color, v.size].filter(Boolean).join(" "),
          mrp: null,
        };
      },
    );
    const result = {
      key,
      listingId: String(row._id),
      brand: plain(raw.brand || source.brand || source.name),
      published:
        row.product?.isActive === true &&
        !row.product.partnerArchived &&
        String(row.product.partnerListing) === String(row._id),
      catalogueOnly: row.product?.catalogueOnly === true && row.product.isActive === false &&
        !row.product.partnerArchived && String(row.product.partnerListing) === String(row._id),
      excluded: row.publicationState === "excluded",
      productId: row.product?._id,
      held: !!row.publicationHold,
      publicationState: row.publicationState,
      protected: publication.protectedListing(row, row.product, source),
      verifiedAt: row.lastVerified,
      pendingSource: !!row.prepared,
      variants,
      name: plain(raw.name || row.externalId),
      url: row.canonical || raw.url,
      previous: row.problem,
      issues,
      stock: row.inventory?.state || "unknown",
    };
    if (pending) issues.push("Finish MRP source verification");
    if (expired) issues.push("MRP authorization expired");
    if (unavailable) issues.push("Refresh supplier MRP feed");
    const exempt = mrp.exempt(target, raw);
    result.mrpExempt = exempt;
    if (exempt) totals.exempt++;
    projection.evidence(row, raw, target, variants);
    if (variants.some(v => v.verificationStatus === "conflict") ||
        source.platform === "shopify" && raw.pageMrp?.conflicts?.length)
      issues.push("Official variant prices disagree");
    if (variants.some(v => v.verificationStatus === "review"))
      issues.push("Check price evidence and product identity");
    result.verifiedVariants = variants.filter(v => v.mrp > 0).length;
    result.missingVariants = source.mrpRequired && !exempt
      ? variants.length - result.verifiedVariants : 0;
    totals.variants += variants.length;
    totals.verifiedVariants += result.verifiedVariants;
    totals.missingVariants += result.missingVariants;
    totals.compareVariants += variants.filter(
      (v) => Number(v.compareAt) > 0,
    ).length;
    if (variants.length && variants.every((v) => Number(v.compareAt) > 0))
      totals.compared++;
    result.mrpVerified =
      variants.length > 0 && variants.every((v) => v.mrp > 0);
    if (result.mrpVerified) totals.verified++;
    else if (result.missingVariants) totals.missing++;
    const product = row.product;
    if (product) result.current = product.price;
    if (row.mediaHealth?.broken)
      issues.push("A brand photograph is unavailable. Refresh the gallery.");
    if (row.verificationError) {
      result.warning = plain(row.verificationError);
      if (!result.published)
        issues.push("Refresh stock and price verification");
    }
    if (raw.publicationRestricted) issues.push("Publication restricted");
    if (result.excluded) issues.push("Excluded from the previous selection");

    if (source.platform === "shopify" && !target.currency)
      issues.push("Confirm INR pricing");
    if (raw.discontinued && !row.discontinued)
      issues.push("Publication protected");
    if (!row.product && !row.problem && row.lastSeen)
      issues.push("Review existing listing");
    if (result.protected) issues.push("Publication protected");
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
    let subset;
    try {
      const maySplit = projection.maySplit(row, result, source, target, supplier);
      const { fields, stockPending, withheld } = normalized(
        body.inr && !raw.currency ? { ...raw, currency: "INR" } : raw,
        target,
        row.overrides,
        { preview: !supplier?.marketplaceAccount, isolateCeilings: maySplit },
      );
      if (stockPending) issues.push("Stock verification pending.");
      if (maySplit && !stockPending && (withheld || result.missingVariants))
        subset = projection.coveredSubset(row, raw, target, fields);
      if (withheld && !subset) issues.push(plain(withheld.message));
      result.category = fields.category;
      result.gender = fields.gender;
      result.image = fields.image;
      result.price = subset?.price ?? fields.price;
      if (result.price > 0) totals.priced++;
      if (result.published) {
        const prices = new Map(
          (product.variantPrices || []).map((v) => [
            JSON.stringify([v.size || "", v.color || ""]),
            v.customerUnitAmount,
          ]),
        );
        result.variantChange = false;
        fields.variantPrices.forEach((v, index) => {
          const prior = prices.get(
            JSON.stringify([v.size || "", v.color || ""]),
          );
          const previous = prior ?? Math.round(result.current * 100);
          if (previous !== v.customerUnitAmount) {
            result.variantChange = true;
            variants[index].current = previous / 100;
          }
        });
      }
      fields.variantPrices.forEach((v, i) => {
        projection.price(variants[i], v);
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
    const quoted = variants.map(v => v.price).filter(value => value > 0);
    result.priceMin = quoted.length ? Math.min(...quoted) : null;
    result.priceMax = quoted.length ? Math.max(...quoted) : null;
    if (source.mrpRequired && !exempt && !result.mrpVerified && !subset)
      issues.push("Supply verified MRP");
    result.issues = [...new Set(issues)];
    result.previewCandidate = !supplier?.marketplaceAccount && result.issues.length > 0 &&
      result.issues.every(issue => ["Supply verified MRP", "Connect inventory endpoint",
        "Confirm one-unit fulfilment or provide counts", "Stock verification pending."].includes(issue));
    result.retryable = publication.canRetry(result);
    for (const issue of result.issues)
      reasons[issue] = (reasons[issue] || 0) + 1;
    rows.push(result);
    // Routine background scans change __v even if commercial terms are identical.
    hash.update(
      JSON.stringify([
        row._id,
        product,
        { ...result, verifiedAt: undefined,
          variants: variants.map(v => ({ ...v, lastCheckedAt: undefined })) },
        row.overrides,
        raw,
      ]),
    );
    // Operational observations cannot grant approval or alter its token.
    if (live) {
      const status = projection.liveStatus(row, raw, result, applied, ready, failed.has(row.externalId));
      live.add(row, status);
      totals.shoppableVariants += result.shoppableVariants;
    }
  }
  if ([...uploadMatches.values()].some((n) => n > 1))
    throw bad(
      "A variant ID matches more than one option. Check the supplier sheet.",
    );
  const liveChange =
    rows.some((r) => r.published) &&
    Boolean(
      (settings.priceMode &&
        (settings.priceMode !== source.priceMode ||
          settings.pricingBasis !== source.pricingBasis)) ||
      (source.ceilingProfit ?? null) !== settings.ceilingProfit ||
      (source.mrpDraft &&
        (source.mrpDraft.mode !== "auto" ||
          (source.mrpPolicy?.mode || "auto") !== "auto")) ||
      rows.some(
        (r) =>
          r.published &&
          (r.price !== r.current ||
            r.variantChange ||
            (uploadMatches.has(r.key) &&
              source.verifiedMrps?.[r.key] !== settings.verifiedMrps[r.key]) ||
            r.variants.some(
              (v) =>
                uploadMatches.has(v.key) &&
                source.verifiedMrps?.[v.key] !== settings.verifiedMrps[v.key],
            )),
      ),
    );
  if (supplied.size) throw bad("Unrecognized MRP key: " + [...supplied][0]);
  return {
    source,
    settings,
    preview: {
      liveChange,
      ...(live ? { salesReadiness: await live.report(Audit) } : {}),
      catalogue: publication.catalogue(rows, source),
      catalogueAlerts: session
        ? []
        : await publication.catalogueAlerts(source, rows),
      mrp: totals,
      mrpCheckedAt: target.mrpCheckedAt,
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
  // Unlike /repair/apply this action cannot grant an approval, apply a
  // proposed source, or publish a new listing. The worker reads live policy.
  r.post(
    "/repair/activate",
    handle(async (req) => {
      const { source: id, revision } = req.body || {};
      if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id) ||
          !Number.isSafeInteger(revision) || revision < 0 ||
          Object.keys(req.body).some(k => k !== "source" && k !== "revision"))
        throw bad("Select a saved connection and refresh its settings.");
      const join = job => {
        if (job?.mode !== "activate" || job.observedRevision !== revision)
          throw bad("Another check is running. Wait until it finishes.");
        return { job: job._id, scheduled: true, joined: true };
      };
      const active = () => Job.findOne({ connection: id, active: true })
        .select("mode observedRevision").lean();
      try {
        const result = await mongoose.connection.transaction(async session => {
          const source = await Connection.findById(id).session(session);
          const issue = activation.restriction(source, revision);
          if (issue) throw bad(issue);
          const running = await active().session(session);
          if (running) return join(running);
          if (!await readySupplier(source.supplier, session))
            throw bad("Verify the supplier and confirm delivery before activation.");
          if (!await Listing.exists(activation.scope(id)).session(session))
            throw bad("Publish the approved listings before requesting activation.");
          const [job] = await Job.create([{
            connection: id, mode: "activate", activeOnly: true,
            observedRevision: revision, status: "queued", active: true,
            due: new Date(), createdBy: req.user._id,
          }], { session });
          await Audit.create([{
            connection: id, actor: req.user._id, job: job._id,
            type: "activation-requested",
            message: "Recheck approved storefront listings under saved settings.",
            after: { revision },
          }], { session });
          return { job: job._id, scheduled: true, joined: false };
        });
        if (!result.joined) require("../utils/partner/queueWake").wake("inventory");
        return result;
      } catch (error) {
        // The partial unique index serializes simultaneous requests across instances.
        if (error.code !== 11000) throw error;
        return join(await active());
      }
    }),
  );
  r.post(
    "/repair/verify",
    handle(async (req) => {
      const { source: id, revision, automation } = req.body;
      let job;
      await mongoose.connection.transaction(async (session) => {
        const c = await Connection.findById(id).session(session);
        if (!c || c.paused || c.configurationRevision !== revision)
          throw bad("Refresh this connection and retry.");
        if (await Job.exists({ connection: id, active: true }).session(session))
          throw bad("A check is running. Wait until it finishes.");
        let next;
        try {
          next = automation
            ? feed.policy(automation, c, req.user._id)
            : c.mrpDraft ||
              c.mrpPolicy ||
              feed.policy({ mode: "auto" }, c, req.user._id);
        } catch (e) {
          throw bad(e.message);
        }
        if (next.mode !== "auto" && !mrp.current(next))
          throw bad("Renew approval for this MRP source.");
        // Verify a private copy. Refreshing a feed cannot replace the checkout snapshot.
        if (!automation && !c.mrpDraft)
          next = { ...next, id: require("node:crypto").randomUUID() };
        c.mrpDraft = { ...next, check: "pending" };
        await c.save({ session });
        [job] = await Job.create(
          [
            {
              connection: id,
              mode: "prepare",
              status: "queued",
              active: true,
              due: new Date(),
              createdBy: req.user._id,
            },
          ],
          { session },
        );
        await Audit.create(
          [
            {
              connection: id,
              actor: req.user._id,
              job: job._id,
              type: "mrp-verification",
              message: "Check MRP source · " + next.mode,
              after: feed.summary(next),
            },
          ],
          { session },
        );
      });
      require("../utils/partner/queueWake").wake("inventory");
      return { job: job._id };
    }),
  );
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
        if (
          source.mrpDraft &&
          (source.mrpDraft.check !== "complete" || !req.body.publish)
        )
          throw bad("Verify the MRP source and confirm eligible products.");
        if (preview.token !== req.body.token)
          throw bad("The catalogue or settings changed. Preview again.");
        if (preview.liveChange && req.body.applyLive !== true)
          throw bad("Review and approve changes to active listings first.");
        if (req.body.publish === true) {
          const remaining = req.body.remaining === true;
          const picked = req.body.selected;
          const eligible = preview.rows.filter(
            (row) =>
              !row.published &&
              (!row.issues.length || (remaining && !picked && row.retryable)),
          );
          if (
            picked !== undefined &&
            (!Array.isArray(picked) ||
              !picked.every((k) => typeof k === "string"))
          )
            throw bad("Choose products from the preview.");
          const keys = new Set(picked ?? eligible.map((row) => row.key));
          const chosen = eligible.filter((row) => keys.has(row.key));
          const all = req.body.publishAll === true;
          if (all) {
            if (!remaining || picked !== undefined || req.body.activateOnly || !preview.ready)
              throw bad("Use Publish All Products for the approved brand only.");
            const permission = source.cataloguePermission;
            const approved = permission?.approvedAt && permission.origin === source.origin &&
              String(permission.supplier) === String(source.supplier);
            if (!approved) {
              if (req.body.confirmContent !== true)
                throw bad("Confirm permission to list this brand and use its content.");
              settings.cataloguePermission = {
                approvedBy: req.user._id, approvedAt: new Date(),
                supplier: source.supplier, origin: source.origin,
              };
            }
            settings.awaitingPublication = false;
            if (req.body.showPending === true) {
              settings.cataloguePermission = {
                ...(settings.cataloguePermission || permission),
                showPending: true, approvedBy: req.user._id, approvedAt: new Date(),
              };
            }
            // Only the explicit brand-wide action may opt previously blocked rows
            // into future checks. A supplier request grants no such permission.
            if (req.body.approveWaiting === true && settings.autoPublish)
              settings.releaseWhenReady = true;
          }
          const release = remaining && !picked && (settings.releaseWhenReady ||
            (all && req.body.showPending === true));
          const configurationOnly =
            req.body.activateOnly === true &&
            source.mrpDraft &&
            !picked &&
            !eligible.length &&
            preview.published > 0 &&
            preview.rows
              .filter((r) => r.published)
              .every((r) => !r.issues.length);
          if (
            (!chosen.length && !configurationOnly && !release) ||
            chosen.length !== keys.size
          )
            throw bad(
              "No matching eligible products. Review the remaining issues.",
            );
          if (
            !remaining &&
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
          const groups = configurationOnly
            ? {}
            : publication.selection(preview.rows, keys, release);
          const onlyUnpublished =
            !configurationOnly && !req.body.applyLive && !preview.liveChange;
          // Existing approvals are scoped to matching records. Legacy holds and explicit
          // selections cannot be lifted by a sync or by simply saving settings.
          for (const [group, ids] of Object.entries(groups)) {
            if (!ids.length) continue;
            await Listing.updateMany(
              { connection: source._id, _id: { $in: ids } },
              {
                $set: {
                  publicationHold: group === "excluded" || group === "held",
                  publicationState: {
                    approved: "approved",
                    waiting: "blocked",
                    held: "approval",
                    excluded: "excluded",
                  }[group],
                },
              },
              { session },
            );
          }
          // Even a first authorization with no ready rows can recheck fresh,
          // already-stored drafts without downloading the whole brand again.
          const waitingIds = new Set(groups.waiting || []);
          const targets = all
            ? [...chosen, ...preview.rows.filter((r) => waitingIds.has(r.listingId))]
            : chosen.length ? chosen : preview.rows.filter((r) => waitingIds.has(r.listingId));
          const existingOnly =
            onlyUnpublished &&
            // A missing price needs a fresh source check even after a recent sync.
            !(all && preview.catalogue.missingMrp) &&
            targets.length > 0 &&
            source.repairEnabled &&
            source.dispatchConfirmed === settings.dispatchConfirmed &&
            source.currency === (settings.currency || source.currency) &&
            !(source.lastPartial > source.lastSuccess) &&
            !source.mrpDraft &&
            !source.lastError &&
            settings.mrpPolicy?.mode !== "feed" &&
            targets.every(
              (r) =>
                !r.pendingSource && !r.retryable &&
                !r.warning &&
                Date.now() - Number(r.verifiedAt) <= 300000,
            );
          const [job] = await Job.create(
            [
              {
                connection: source._id,
                mode: "publish",
                remaining: onlyUnpublished,
                activeOnly: !!configurationOnly,
                existingOnly,
                ...(existingOnly
                  ? {
                      scope: targets.map((row) => row.listingId),
                      expected: targets.length,
                    }
                  : {}),
                status: "queued",
                active: true,
                due: new Date(),
                createdBy: req.user._id,
              },
            ],
            { session },
          );
          jobId = job._id;
        } else if (!settings.releaseWhenReady) {
          // A settings-only request cannot accidentally publish drafts when
          // the next background scan sees the new supplier evidence.
          const held = preview.rows
            .filter((r) => !r.published && !r.protected && !r.excluded)
            .map((r) => r.listingId);
          if (held.length)
            await Listing.updateMany(
              { connection: source._id, _id: { $in: held } },
              { $set: { publicationHold: true, publicationState: "approval" } },
              { session },
            );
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
              nextRun: jobId ? source.nextRun : new Date(),
            },
            $unset: { mrpDraft: 1 },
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
              message:
                (jobId ? "Publishing requested" : "Settings saved") +
                " · " +
                preview.candidates +
                " eligible · " +
                preview.catalogue.waiting +
                " unpublished",
              before: rules(source),
              after: {
                ...settings,
                mrpPolicy: feed.summary(settings.mrpPolicy),
              },
            },
          ],
          { session },
        );
      });
      if (jobId) require("../utils/partner/queueWake").wake("inventory");
      return { scheduled: true, job: jobId };
    }),
  );
};
