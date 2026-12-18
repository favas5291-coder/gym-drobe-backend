"use strict";
const crypto = require("node:crypto");
const { wake } = require("./queueWake");
const mongoose = require("mongoose");
const { isDeepStrictEqual } = require("node:util");
const {
  Connection,
  Listing,
  Job,
  Audit,
  Failure, PreviewFailure,
} = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const Supplier = require("../../models/Supplier");
const adapters = require("./adapters");
const activation = require("./activation");
const progress = require("./scanProgress");
const verification = require("./verificationQueue");
const health = require("./sourceHealth");
const safety = require("./importSafety");
const { batchEnd, loadBatch, indexRows } = require("./batch");
const { identities, reconcileStock, orderable, transition } = require("./variantLedger");
const { normalized, plain } = require("./product");
const { secureUrl } = require("./access");
const { nextRun, snapshot } = require("./inventory");
const STOCK = [
  "availabilityOptions",
  "stock",
  "variants",
  "sizes",
  "colors",
  "variantSkus",
];
const PRICE = ["price", "discount", "variantPrices"];
const same = (a, b) =>
  a === b || (a == null && b == null) ||
  isDeepStrictEqual(
    JSON.parse(JSON.stringify(a ?? null)),
    JSON.parse(JSON.stringify(b ?? null)),
  );
// Page cache timestamps and failed evidence probes are operational metadata.
// Continue saving the cache, but only audit changed product or MRP values.
function stableObservation(row) {
  if (row?.observation?.inspectedAt == null) return row;
  const { inspectedAt, ...observation } = row.observation;
  return { ...row, observation };
}
function comparableSource(source) {
  if (!source) return source;
  const { pageMrp, offerProof, ...rest } = stableObservation(source);
  if (Array.isArray(rest.variants)) rest.variants = rest.variants.map(stableObservation);
  if (offerProof) rest.offerProof = {key:offerProof.key};
  if (!pageMrp) return rest;
  if (pageMrp.values?.length) rest.pageMrp = { values: pageMrp.values };
  if (pageMrp.conflicts?.length) rest.pageMrp = { ...rest.pageMrp, conflicts: pageMrp.conflicts };
  return rest;
}
const fieldsOf = (doc, keys) =>
  Object.fromEntries(keys.map((k) => [k, doc.get(k)]));
async function enqueue(connection, mode = "sync", actor) {
  try {
    const created = await Job.create({
      connection,
      mode,
      active: true,
      status: "queued",
      due: new Date(),
      createdBy: actor,
    });
    if (actor) wake("inventory");
    return created;
  } catch (error) {
    if (error.code !== 11000) throw error;
    return Job.findOne({ connection, active: true });
  }
}
async function record(session, values) {
  await Audit.create([values], { session });
}
async function readySupplier(id, session) {
  const supplier = await Supplier.findById(id)
    .select("+verification +fulfillment")
    .session(session || null)
    .lean();
  return isReady(supplier);
}
function isReady(supplier) {
  return (
    supplier?.status === "active" &&
    supplier.verification?.status === "verified" &&
    supplier.fulfillment?.dispatchToCustomer === true
  );
}
async function applyItem(raw, source, job, session, batch, entry, rechecking, guard, position) {
  const { id, canonical, identityKeys, listing } = entry;
  if (rechecking && !require("./linkedPages").matches(listing, raw)) return "outOfScope";
  if ((job.mode === "activate" || rechecking) &&
      !activation.inScope(source, entry, batch.products.get(String(listing?.product))))
    return "outOfScope";
  if (
    job.mode === "retry" &&
    job.verifyScope !== "failed" &&
    !(await Listing.exists({
      connection: source._id,
      externalId: id,
      problem: { $gt: "" },
    }).session(session)) &&
    !(await Failure.exists({
      connection: source._id,
      identity: id,
      open: true,
    }).session(session))
  )
    return "duplicate";

  const row = listing || new Listing({ connection: source._id, externalId: id });
  entry.record = row;
  // A private preview may have found this identity first. It does not
  // authorize creating a product on a refresh of existing items only.
  const previewOnly = !row.source && !row.product && !row.applied && row.prepared;
  if ((!listing || previewOnly) && job.mode === "sync" && !source.importNew)
    return "skipped";

  // Preparation refreshes the private review snapshot only. Do not change
  // publication, checkout identity, verified inventory or price history.
  if (job.mode === "prepare") {
    if (
      (!listing && !job.verifyScope) ||
      row.externalId !== id ||
      (row.canonical && canonical !== row.canonical)
    )
      return "duplicate";
    if (row.prepared?.job?.equals(job._id)) return "duplicate";
    if (!listing) {
      // A new draft has no Product, checkout source, verified stock or
      // approval. Only the private preview reads its captured facts.
      row.canonical = canonical;
      row.identityKeys = identityKeys;
      row.publicationState = "approval";
    }
    row.prepared = { job: job._id, raw, at: new Date(), revision: source.configurationRevision };
    batch.pending.push(row);
    return "updated";
  }
  // Keep private previews intact during activation. Only fresh inputs count.
  if (job.mode !== "activate" && (source.repairEnabled || job.mode === "publish"))
    row.prepared = undefined;
  else if (job.mode !== "activate" && row.prepared) {
    // Old adapters omitted secondary labels. Keep only those labels across
    // scans when the current variant ID still matches, never stale price or stock.
    const labels = new Map(
      (row.prepared.raw?.variants || []).map((v) => [v.id, v.size]),
    );
    row.prepared = {
      ...row.prepared,
      raw: {
        ...raw,
        variants: raw.variants?.map((v) => ({
          ...v,
          size: v.size || labels.get(v.id),
        })),
      },
    };
  }
  if (job.mode === "publish" && !listing) return "duplicate";
  const prior = row.source;
  let product = row.product ? batch.products.get(String(row.product)) : null;
  if (!product && listing && (row.applied || row.product)) {
    // Only restore the private pointer from an exact reciprocal link, matching
    // supplier and canonical source. Never recreate a deleted or manual item.
    product = await Product.findOne({ partnerListing: row._id, supplier: source.supplier })
      .select("+supplier +partnerListing +partnerArchived +meeshoProductLink +marketplaceAccount +marketplaceListing +marketplaceCommercial +fulfillment")
      .session(session);
    if (!product || !canonical || product.meeshoProductLink !== canonical)
      throw Error("Confirm the missing link to the original product.");
    row.product = product._id;
  }
  if ((job.remaining && product?.isActive) ||
      (job.activeOnly && job.mode !== "activate" && !product?.isActive))
    return "outOfScope";
  if (product && (!product.partnerListing?.equals(row._id) ||
      !product.supplier?.equals(source.supplier))) {
    throw Error("Confirm the supplier and product link before changing this listing.");
  }
  if (job.existingOnly && (row.verificationError || !row.lastVerified ||
      Date.now() - Number(row.lastVerified) > 300000))
    throw Error("Stock verification expired. Refresh this product before publishing.");
  if (row.product && !product)
    throw Error("The linked product was removed. Review the listing.");
  if (
    listing &&
    row.externalId !== id &&
    (!canonical || row.canonical !== canonical)
  )
    throw Error(
      "SKU reused by a different source product. Review identity before merging.",
    );
  if (row.lastSeen?.equals(job._id)) {
    if (
      row.canonical !== canonical ||
      !same({ ...comparableSource(row.source), url: canonical }, { ...comparableSource(raw), url: canonical })
    )
      throw Error(
        "Conflicting entries identify the same product on this traversal.",
      );
    return "duplicate";
  }
  // Evaluate the stored page guard only after the scope and identity gates.
  // An unrelated or duplicate row must not create a hold on a selected item.
  if (safety.quarantine(job, batch, entry, raw, guard, position, source)) return "quarantined";
  const wasOrderable = orderable(product) && !row.problem && !row.verificationError;
  const mayRecover = Boolean(product && (product.isActive || product.catalogueOnly ||
    row.publicationState === "blocked"));
  function recordTransition() {
    const type = transition(wasOrderable, product, mayRecover);
    if (!type) return;
    batch.events.push({
      connection: source._id, job: job._id, listing: row._id, type,
      message: type === "purchase-recovered"
        ? "Fresh checks restored at least one orderable option."
        : "No orderable option remains after the latest source check.",
    });
  }
  row.externalId = id;
  row.identityKeys = [...new Set(identityKeys)];
  row.canonical = canonical;
  row.lastSeen = job._id;
  if (raw.discontinued === true) {
    if (product?.isActive || product?.catalogueOnly) {
      product.catalogueOnly = false;
      product.isActive = false;
      await product.validate();
      batch.changed.push(product);
    }
    recordTransition();
    const alreadyDiscontinued = row.discontinued;
    row.discontinued = true;
    row.publicationState = "protected";
    row.verificationError = "";
    if(!job.existingOnly) row.lastVerified = job.observedAt || new Date();
    row.source = raw;
    batch.pending.push(row);
    if (!alreadyDiscontinued)
      batch.events.push({
        connection: source._id,
        listing: row._id,
        job: job._id,
        type: "discontinued",
        message: "Partner explicitly confirmed discontinuation.",
      });
    return "updated";
  }
  if (!product && canonical) {
    const candidates = batch.manual.get(canonical) || [];
    if (candidates.length) {
      const match = candidates[0];
      const certain =
        candidates.length === 1 &&
        !match.partnerListing &&
        String(match.brand).toLowerCase() ===
          String(raw.brand || source.brand).toLowerCase() &&
        (!match.supplier || match.supplier.equals(source.supplier));
      row.problem =
        certain && match.isActive
          ? ""
          : "Review the existing editor listing before linking this product.";
      row.source = raw;
      batch.pending.push(row);
      return row.problem ? "review" : "skipped";
    }
  }
  const first = !product;
  if (entry.correctedCopies && (!product?.catalogueOnly || product.isActive ||
      product.partnerArchived || product.previewStatus?.pending !== "price" ||
      !source.syncStock || !source.syncPrice || product.availabilityOptions?.some(v => v.available && v.remaining === 0)))
    throw Error("Review changed Shopify sibling identity.");
  // Treat a manual change to any price component as one protected price group.
  const editedPrice =
    !first &&
    row.overrides?.price == null &&
    row.applied?.fields &&
    PRICE.some((k) => !same(product.get(k), row.applied.fields[k]));
  if ((job.mode === "activate" || rechecking) && editedPrice) return "outOfScope";
  const updatePrice = source.syncPrice && !editedPrice;
  const canRelease = updatePrice && row.overrides?.price == null &&
    !batch.supplier?.marketplaceAccount && isReady(batch.supplier) &&
    raw.inventoryUrl && raw.fulfillmentReady === true && raw.deliveryAvailable !== false &&
    !raw.publicationRestricted && !row.mediaHealth?.broken &&
    require("./publication").decide(row, product || { isActive: false }, source, job, "").active;
  let fields, pricingDetails, stockPending, upstreamStock, subset, withheld;
  try {
    ({ fields, pricingDetails, stockPending, withheld } = normalized(raw, source, row.overrides, {
      isolateCeilings: canRelease,
      preview: require("./storeVisibility").authorized(source) && !batch.supplier?.marketplaceAccount,
    }));
    if (!first && !updatePrice)
      require("./pricingReview").checkProtectedCeilings(product, fields.variantPrices);
    upstreamStock = structuredClone({
      stock: fields.stock,
      variants: fields.variants,
      identities: identities(raw),
    });
    if (!first && source.syncStock)
      reconcileStock(fields, row.applied?.sourceStock, product, {
        prior, identities: upstreamStock.identities, statusSales: row.applied?.statusSales,
        correctedCopies: entry.correctedCopies,
      });
    subset = canRelease && !stockPending &&
      require("./verifiedOptions").verifiedOptions(fields, source, raw, product);
    if (withheld && !subset) throw withheld;
  } catch (error) {
    if (product) {
      // Withdraw identity conflicts and invalid prices. Transport failures
      // keep the last good snapshot and fail closed at checkout.
      if (!["CONDITIONAL_PRICE", "VARIANT_IDENTITY"].includes(error.code) && !/exceeds (?:the supplied )?MRP/i.test(error.message)) throw error;
      const decision = require("./publication").decide(row,product,source,job,error.message);
      row.publicationState = decision.state;
      if (product.isActive || product.catalogueOnly) {
        product.catalogueOnly = false;
        product.isActive = false;
        product.offerUntil = 0;
        await product.validate();
        batch.changed.push(product);
        batch.events.push({ connection: source._id, listing: row._id, job:job._id,
          type:error.code === "VARIANT_IDENTITY" ? "variant-review" : "price-review",message:plain(error.message) + " Listing withdrawn pending review." });
      }
    }
    // Preserve the last exact identity for matching and subsequent recovery.
    if (error.code !== "VARIANT_IDENTITY" || !prior) row.source = raw;
    recordTransition();
    row.problem = plain(error.message, 200);
    if (
      error.code !== "VARIANT_IDENTITY" && source.syncStock &&
      (raw.variants || [raw])?.some?.(
        (v) => typeof v?.availability === "boolean",
      )
    ) {
      const inv = require("./inventory").availabilityOnly(raw, row.inventory);
      if (inv) {
        const { changes, restock, ...availability } = inv;
        const full = inv.state === "out" && row.inventory?.state !== "out";
        if (full || changes.length) {
          batch.events.push({
            connection: source._id,
            job: job._id,
            listing: row._id,
            type: full ? "sold-out" : restock ? "restocked" : "variant-out",
            message:
              plain(raw.name) +
              " · " +
              (full
                ? "All variants sold out"
                : changes
                    .slice(0, 12)
                    .map((o) =>
                      [
                        o.color,
                        o.size,
                        o.count === 0 ? "sold out" : "available",
                      ]
                        .filter(Boolean)
                        .join(" "),
                    )
                    .join(", ")),
          });
        }
        row.inventory = availability;
        if(!job.existingOnly) row.lastVerified = job.observedAt || new Date();
      }
    }
    batch.pending.push(row);
    return "review";
  }
  if (first) {
    const suffix = row._id.toString();
    product = new Product({
      slug: "partner-" + suffix,
      sku: "GD-P-" + suffix,
      partnerListing: row._id,
      supplier: source.supplier,
      isActive: false,
    });
  }
  const before = fieldsOf(product, [...Object.keys(fields), "isActive", "catalogueOnly"]);
  // Stock and prices share variant identities. A disabled sync never changes the other's mapping.
  if (
    !first &&
    (!updatePrice || !source.syncStock) &&
    (!same(fields.sizes, product.sizes) || !same(fields.colors, product.colors))
  )
    throw Error(
      "Variant options changed while stock or price synchronization was disabled.",
    );
  // Keep full inventory observations and MRP coverage in the importer.
  // Only the public product receives the covered, orderable subset.
  const allFields = fields;
  const coverage = require("./coverage");
  const priorOptions = wasOrderable
    ? coverage.measure(raw, allFields.variantPrices, product) : undefined;
  if (subset) fields = subset;
  // Local SKUs are globally unique. Preserve original SKUs on the source
  // for checkout, exact variant links, purchasing and evidence verification.
  if (entry.separateSkus)
    fields.variantSkus = require("./shopifySiblings").localSkus(raw, fields, entry.separateSkus);
  const managed = {};
  for (const [key, value] of Object.entries(fields)) {
    if (
      !first &&
      ((STOCK.includes(key) && !source.syncStock) ||
        (PRICE.includes(key) && !updatePrice))
    )
      continue;
    if (
      !first &&
      !STOCK.includes(key) &&
      row.applied?.fields &&
      // Older imports never managed colour galleries. Fill the original
      // empty array once, preserving populated or deliberately cleared groups.
      !(key === "colorImages" && row.applied.fields.colorImages == null &&
        !product.colorImages?.length) &&
      // Earlier versions left the schema defaults on linked product records.
      // Adopt only untouched defaults. Once tracked, an edit or clearing a
      // field is an override and must survive later refreshes.
      !(key === "optionLabels" && row.applied.fields.optionLabels == null &&
        product.optionLabels?.size === "Size" && product.optionLabels?.color === "Colour") &&
      !(key === "whatsIncluded" && row.applied.fields.whatsIncluded == null && !product.whatsIncluded) &&
      !same(product.get(key), row.applied.fields[key]) &&
      !(PRICE.includes(key) && row.overrides?.price != null)
    )
      continue;
    if (first || !same(product.get(key), value)) product.set(key, value);
    managed[key] = true;
  }
  // Keep freshness separate from monetary fields and their change history.
  if (source.autoOffers || product.offerUntil != null) {
    const until =
      source.autoOffers && (first || updatePrice) && !source.paused
        ? Date.now() + Math.max(15, (source.interval || 1440) * 2) * 60000
        : 0;
    const visible = until && product.variantPrices.some((v) => v.comparison);
    if (!visible) product.offerStarted = undefined;
    else if (!product.offerStarted || !(product.offerUntil > Date.now()))
      product.offerStarted = Date.now();
    product.offerUntil = visible ? until : undefined;
  }
  product.meeshoProductLink = canonical;
  if (raw.inventoryUrl) secureUrl(raw.inventoryUrl, source.origin);
  // Reuse the same verified price ceilings used to build this listing in
  // progress counters. Preparation and invalid items still use a separate check.
  entry.evidence = {
    verified: allFields.variantPrices.length > 0 &&
      allFields.variantPrices.every((v) => Number.isSafeInteger(v.mrpUnitAmount) && v.mrpUnitAmount > 0),
    exempt: require("./mrp").exempt(source, raw),
  };
  const mrpVerified = !source.mrpRequired || entry.evidence.exempt || entry.evidence.verified;
  const covered = mrpVerified || Boolean(subset);
  const statusBlocked =
    fields.availabilityOptions?.length && !source.statusSales;
  const eligible = Boolean(
    !statusBlocked &&
    covered &&
    raw.inventoryUrl &&
    raw.fulfillmentReady === true &&
    isReady(batch.supplier),
  );
  const supplier = batch.supplier;
  let reason = "";
  if (stockPending || (!first && product.catalogueOnly && !source.syncStock))
    reason = "Stock verification pending.";
  else if (statusBlocked)
    reason = "Confirm single-unit fulfilment or connect a quantity feed.";
  else if (!covered) reason = "A verified MRP is missing.";
  else if (raw.deliveryAvailable === false)
    reason = "Delivery is unavailable for this product.";
  else if (!raw.inventoryUrl)
    reason = "Connect an authoritative inventory feed.";
  else if (!raw.fulfillmentReady)
    reason = "Supplier dispatch readiness is unconfirmed.";
  else if (!eligible)
    reason = "Verify the supplier and enable direct dispatch.";
  else if (supplier?.marketplaceAccount && fields.availabilityOptions?.length)
    reason = "Connect supplier quantities for marketplace settlement.";
  else if (supplier?.marketplaceAccount) {
    if (!raw.commercialDetails)
      reason =
        "Supply approved commercial details for the marketplace supplier.";
    else if (
      (raw.variants || [raw]).some(
        (v) => (v.supplierCost ?? raw.supplierCost) == null,
      )
    )
      reason = "Supply the agreed supplier cost for every variant.";
    else if (
      !(await require("./commercial").applyCommercial({
        supplier,
        product,
        publish: require("./publication").decide(row,product,source,job,"").active,
        fields: fieldsOf(product, Object.keys(fields)),
        raw,
        source,
        session,
      }))
    )
      reason =
        "Check the supplier account, accepted terms, authorized brand and category.";
  }
  if (source.platform === "shopify" && raw.pageMrp?.conflicts?.length)
    reason = "Official variant prices disagree.";
  if (raw.publicationRestricted === true) reason = "Publication restricted.";
  const decision = require("./publication").decide(row,product,source,job,reason);
  const display = require("./storeVisibility").mayDisplay({
    row, product, source, job, supplier, state:decision.state, reason, raw,
  });
  if (display || product.catalogueOnly) product.catalogueOnly = display;
  require("./storeVisibility").syncPreview({ product, source, raw, fields, pricingDetails, reason, allowEstimate: first || updatePrice, display, mrpVerified, row, job, first });
  if (display) {
    product.offerUntil = undefined;
    product.offerStarted = undefined;
    if (!before.catalogueOnly && !before.isActive) job.previews++;
  }
  row.publicationState = decision.state;
  product.isActive = decision.active;
  if (decision.active && row.publicationHold) row.publicationHold = false;
  if (row.problem && decision.active) job.repaired = (job.repaired || 0) + 1;
  if (first || product.isModified()) {
    await product.validate();
    batch.changed.push(product);
  }
  recordTransition();
  const after = fieldsOf(product, [...Object.keys(fields), "isActive", "catalogueOnly"]);
  row.product = product._id;
  if (first || updatePrice) row.pricingDetails = pricingDetails;
  row.unitProfitPaise = require("./pricing").listingProfit(
    after.price,
    raw,
    row.overrides,
  );
  row.problem = product.isActive
    ? ""
    : reason ||
      (decision.state === "protected"
        ? "Publication protected by administrator."
        : decision.state === "excluded" ? "Left out of the approved selection." : "Ready for publication approval.");
  row.source = raw;
  row.discontinued = false;
  if (first || source.syncStock) {
    if(!job.existingOnly) row.lastVerified = job.observedAt || new Date();
    row.verificationError = "";
    const status =
      allFields.availabilityOptions?.length === allFields.variantPrices.length &&
      require("./inventory").availabilityOnly(raw, row.inventory);
    const { inventory, changes, restocked } = status
      ? {
          inventory: { ...status, changes: undefined, restock: undefined },
          changes: status.changes,
          restocked: status.restock,
        }
      : snapshot(after, row.inventory);
    if (stockPending) inventory.state = "unknown";
    const priorState = row.inventory?.state;
    row.inventory = inventory;
    const event = async (type, detail) =>
      batch.events.push({
        connection: source._id,
        job: job._id,
        listing: row._id,
        type,
        message: plain(raw.name) + " · " + detail,
      });
    if (inventory.state === "out" && priorState !== "out")
      await event("sold-out", "All variants sold out");
    if (restocked || changes.length) {
      const detail = changes
        .slice(0, 12)
        .map((v) =>
          [
            v.color,
            v.size,
            status
              ? v.available
                ? "available"
                : "sold out"
              : v.before + " → " + v.count,
          ]
            .filter(Boolean)
            .join(" "),
        )
        .join(", ");
      await event(
        restocked ? "restocked" : "variant-out",
        detail || "Available again",
      );
    }
  }
  if (!job.existingOnly && job.mode !== "retry")
    require("./signals").observe(row, source, job, batch.events);
  const tracked = { ...row.applied?.fields };
  for (const key of Object.keys(managed)) tracked[key] = after[key];
  const assessment = require("./pricingReview").reviewVariants({
    details: pricingDetails, prior, raw, product, before,
    overrides: row.overrides, previousRisk: row.applied?.marginRisk,
  });
  for (const issue of assessment.issues) batch.events.push({
    connection: source._id, job: job._id, listing: row._id,
    type: issue.type, message: plain(raw.name) + " · " + issue.message,
  });
  const measured = coverage.measure(raw, allFields.variantPrices, product);
  if (orderable(product)) {
    // Recovery has its own audit event. Record direct activations here so
    // today's totals also include new products that went straight on sale.
    if (!wasOrderable && !mayRecover) batch.events.push({
      connection: source._id, job: job._id, listing: row._id, type: "first-activation",
      message: "First orderable option released on an approved listing.",
    });
    if (!wasOrderable && job.activatedProducts != null) job.activatedProducts++;
    // Count real changes to orderable selections, including partial releases
    // on a product that was already active. Evidence alone never counts.
    job.activatedVariants += wasOrderable
      ? coverage.changes(priorOptions, measured)?.optionsEnabled || 0
      : measured?.eligible.length ?? (raw.variants?.length ? 0 : 1);
  }
  const delta = coverage.changes(row.applied?.coverage, measured);
  if (delta) batch.events.push({
    connection: source._id, job: job._id, listing: row._id,
    type: "option-coverage", after: delta,
    message: "Variant coverage changed. " + (row.problem || (withheld
      ? "Price above MRP." : !mrpVerified ? "Partial MRP coverage." : "Stock or selection updated.")),
  });
  row.applied = {
    coverage: measured,
    marginRisk: assessment.risk,
    fields: tracked,
    statusSales: source.statusSales,
    sourceStock:
      source.syncStock || first ? upstreamStock : row.applied?.sourceStock,
    everPublished: Boolean(product.isActive || row.applied?.everPublished),
  };
  batch.pending.push(row);
  const changed = !same(before, after);
  if (!first && changed) {
    if (
      before.stock > 0 &&
      (after.stock === 0 ||
        Math.abs(after.stock - before.stock) > Math.max(10, before.stock * 0.5))
    )
      batch.events.push({
        connection: source._id,
        job: job._id,
        listing: row._id,
        type: "stock-change",
        message: plain(raw.name),
      });
  }
  if (first || changed || !same(comparableSource(prior), comparableSource(raw)))
    batch.events.push({
      connection: source._id,
      listing: row._id,
      job: job._id,
      type: first ? "imported" : "updated",
      before: first ? null : before,
      after,
      message: plain(raw.name),
    });
  if (!eligible && first)
    batch.events.push({
      connection: source._id,
      listing: row._id,
      job: job._id,
      type: "supplier-review",
      message:
        "Check MRP policy, live inventory and verified supplier dispatch before publication.",
    });
  if (product.isActive && !before.isActive) job.published++;
  // The source record was repaired even if commercial approval is outstanding.
  entry.validated = true;
  if (!product.isActive) return "review";
  return first ? "imported" : changed ? "updated" : "skipped";
}
function fence(job) {
  return {
    _id: job._id,
    lease: job.lease,
    status: "running",
    active: true,
    leaseUntil: { $gt: new Date() },
  };
}
// Publish a recent, approved snapshot directly. Revalidation still runs in
// applyItem, and this path must never advance the stock clock for the brand.
async function checkedPage(job) {
  const offset = Number(job.cursor || 0);
  const batch = await Job.findOne(fence(job))
    .select("+scope").slice("scope",[offset,25]).lean();
  const ids = batch?.scope || [];
  if (!ids.length) throw Error("Missing approval scope. Review the publishing request.");
  const listings = await Listing.find({connection:job.connection,_id:{$in:ids}})
    .select("source").sort({_id:1}).lean();
  const next = offset + ids.length;
  return {rows:listings.map(r=>r.source), next:next<job.expected ? String(next) : null};
}
const changed = () => Object.assign(Error("Connection settings changed. Refresh and retry."), { code: "SOURCE_CHANGED" });
const revisionFilter = source => ({
  _id: source._id, configurationRevision: source.configurationRevision || 0, paused: { $ne: true },
});

// Detect outside a transaction. Persist only connection details after checking
// both the lease and the revision. In particular never save an in-memory
// preview policy or turn on live repair as part of detection.
async function detectPlatform(source, job, reader) {
  const detected = await adapters.detect(source, reader);
  if (!detected?.platform) throw Error("No supported catalogue detected.");
  const settings = { platform: detected.platform, ...(detected.feed ? { feed: detected.feed, discoveredFeed: !source.feed } : {}) };
  await mongoose.connection.transaction(async session => {
    const claimed = await Job.updateOne(fence(job), { $set: {
      observedRevision: source.configurationRevision, stage: job.mode==="prepare" ? "catalogue" : nextStage(job),
    } }, { session });
    if (!claimed.matchedCount) throw Error("Lease expired.");
    const updated = await Connection.updateOne({ ...revisionFilter(source), platform: { $in: [null, ""] } },
      { $set: settings }, { session });
    if (!updated.matchedCount) throw changed();
  });
  Object.assign(source, settings);
}
function nextStage(job) {
  if (job.verifyScope === "failed" || job.mode === "retry") return "retry";
  return job.mode === "prepare" ? "verification" : "import";
}
function retryStore(job) {
  return job.mode === "prepare" ? PreviewFailure : Failure;
}
function failedKey(raw, source, page, i) {
  const scalar = v => typeof v === "string" || Number.isSafeInteger(v);
  try { return indexRows([raw], source.origin)[0].id; }
  catch { return String([raw?.id, raw?.sku, raw?.url, "page-" + page + "-" + i].find(scalar)).slice(0, 2048); }
}
async function failedOnly(source, job, data) {
  const ids = data.rows.map((raw, i) => failedKey(raw, source, job.page, i));
  const failures = new Set(await retryStore(job).distinct("identity", {
    ...verification.retryFilter(source, job.mode === "prepare"), identity: { $in: ids },
  }));
  data.rows = data.rows.filter((_, i) => failures.has(ids[i]));
  delete data.total;
}
const automation = require("../operations/automation");
async function processJob(job, reader, role, state) {
  const source = await Connection.findById(job.connection).select(
    "+credential",
  );
  if (!source) throw Error("Connection no longer exists.");
  if (source.paused) {
    await Job.updateOne(fence(job), {
      $set: { status: "paused", lease: null, leaseUntil: null },
    });
    return;
  }
  if (job.mode === "activate") {
    const issue = activation.restriction(source, job.observedRevision);
    if (issue || !await readySupplier(source.supplier)) {
      await Job.updateOne(fence(job), { $set: {
        active: false, status: "needs-review", staged: null, lease: null, leaseUntil: null,
        scanFinishedAt: new Date(), scanError: issue || "Confirm supplier readiness before activation.",
      } });
      return;
    }
  }
  if (job.observedRevision != null && job.observedRevision !== source.configurationRevision)
    throw changed();
  if (job.mode==="prepare" && job.previewConnection)
    Object.assign(source,job.previewConnection);
  if (!job.staged) {
    const claimed = await Job.updateOne(fence(job), { $set: {
      observedRevision: source.configurationRevision, stage: source.platform ? (job.mode==="prepare" ? "catalogue" : nextStage(job)) : "detection",
    } });
    if (!claimed.matchedCount) return;
    if(job.mode==="prepare" && !job.page && !job.previewConnection && health.suspect(source)) {
      const next = await health.candidate(source,reader);
      if (next) {
        const saved = await Job.updateOne(fence(job),{$set:{previewConnection:next,stage:"catalogue"}});
        if(!saved.matchedCount) return;
        Object.assign(source,next);
        job.previewConnection=next;
      }
    }
    if (!source.platform) await detectPlatform(source, job, reader);
  }
  if (job.mode === "prepare") {
    source.repairEnabled = true;
    if (source.mrpDraft) source.mrpPolicy=source.mrpDraft;
  }
  // A staged page may have survived a deploy or a long outage. Never
  // publish it under changed terms, or use a stale page as a fresh check.
  if (job.staged && job.observedAt &&
      (Date.now() - job.observedAt > 300000 ||
       job.observedRevision !== (source.configurationRevision || 0))) {
    // An unconsumed sitemap batch can be refreshed at its exact cursor.
    // Only undo the cycle marker for the discarded, uncommitted page.
    if (job.discoveryMethod === "sitemap" && job.staged.discoveryMethod === "sitemap" &&
        !job.offset && !job.existingOnly && job.cursor?.startsWith("{") &&
        job.observedRevision === (source.configurationRevision || 0)) {
      const digest=job.staged.next
        ? crypto.createHash("sha256").update(String(job.staged.next)).digest("hex")
        : null;
      await Job.updateOne(fence(job), {
        ...(digest ? {$pull:{visited:digest}} : {}),
        $set:{staged:null,status:"queued",lease:null,leaseUntil:null,due:new Date(),
          scanError:"Refreshing the interrupted batch from the brand."}
      });
      return;
    }
    await mongoose.connection.transaction(async session => {
      const retired = await Job.updateOne(fence(job), { $set: {
        active: false, status: "partial", staged: null, lease: null, leaseUntil: null,
        scanFinishedAt: new Date(), scanError: "Source check expired or settings changed. Refreshing from the brand.",
      } }, { session });
      if (retired.modifiedCount && job.mode !== "prepare") {
        await Connection.updateOne({_id:source._id,paused:{$ne:true}},
          {$set:{nextRun:new Date(),lastPartial:new Date()}},{session});
      } else if (retired.modifiedCount && source.mrpDraft) {
        await Connection.updateOne({_id:source._id},{$set:{"mrpDraft.check":"partial"}},{session});
      }
    });
    return;
  }
  // A private catalogue read remains useful when its independent price book
  // is unavailable. No failed book can be applied or refreshed by this path.
  if (job.mode==="prepare" && source.mrpPolicy?.mode && source.mrpPolicy.mode!=="auto"
      && !require("./mrp").current(source.mrpPolicy)) job.pricingFailure="expired";
  if (!job.pricingFailure) {
    try { await require("./mrpFeed").attach(source,{job}); }
    catch (error) {
      if (error.code!=="MRP_SOURCE") throw error;
      if(job.mode!=="prepare") throw error;
      job.pricingFailure="unavailable";
    }
  }
  if (!job.staged) {
    if (!source.logoCheckedAt && job.mode !== "prepare" && job.verifyScope !== "failed") {
      let candidate;
      try {
        const probe = (url, image) =>
          require("./crawl").fetchPage(
            source,
            url,
            image ? ["image/png", "image/jpeg", "image/webp", "image/svg+xml"] : ["text/html"],
            reader,
          );
        [candidate] = await require("../brandLogoSources").discover(
          source.origin,
          probe,
        );
      } catch {
        /* Catalogue synchronization does not depend on artwork availability. */
      }
      await Connection.updateOne(
        revisionFilter(source),
        {
          $set: { logoCheckedAt: new Date(), logoCandidate: candidate || null },
        },
      );
    }
    const data = job.existingOnly ? await checkedPage(job) : await adapters.page(
      source,
      await require("./discovery").upgradeCursor(source, job, () =>
        Listing.distinct("canonical", { connection: source._id, lastSeen: job._id }),
      ),
      reader,
      job.mode === "sync" && !job.page && !source.autoOffers && !source.mrpPolicy &&
      !source.releaseWhenReady && !source.pendingSync
        ? source.feedEtag
        : null,
      job,
    );
    const fields=job.schemaSample || (data.rows.length && health.sample(source,data.rows));
    if (job.verifyScope === "failed") await failedOnly(source, job, data);
    if (!job.existingOnly) await require("./media").enrich(source, data.rows, reader, Listing, {
      prepare: job.mode === "prepare",
      activate: job.mode === "activate",
    });
    if (
      job.mode !== "prepare" && !job.discovered &&
      !source.brand &&
      data.rows[0]?.brand &&
      source.name === new URL(source.origin).hostname
    ) {
      const name = plain(data.rows[0].brand, 100);
      await Connection.updateOne(revisionFilter(source), { $set: { name } });
    }
    await require("./viewPriority").prioritize(source, job, data, Listing);
    await safety.preflight(source, job, data);
    const nextDigest = data.next
      ? crypto.createHash("sha256").update(String(data.next)).digest("hex")
      : null;
    if (
      (nextDigest &&
        (await Job.exists({ _id: job._id, visited: nextDigest }))) ||
      job.page >= 50000
    )
      throw Error("Pagination did not advance or exceeded the source limit.");
    if (Buffer.byteLength(JSON.stringify(data)) > 8000000)
      throw Error("Partner page too large. Supply smaller pages.");
    if (!await Connection.exists(revisionFilter(source))) throw changed();
    const observedAt = new Date();
    const saved = await Job.updateOne(fence(job), {
      ...(nextDigest ? { $push: { visited: nextDigest } } : {}),
      $inc: { duplicates: data.duplicates || 0, recovered: data.recovered || 0 },
      $set: {
        issue: null, stage: nextStage(job),
        ...(fields ? {schemaSample: fields} : {}),
        ...(job.pricingFailure ? {pricingFailure:job.pricingFailure} : {}),
        ...(Number.isSafeInteger(data.total) ? { expected: data.total } : {}),
        ...(data.discoveryMethod ? { discoveryMethod:data.discoveryMethod,
          discoveryReasons:data.reasons, discoverySkipped:data.skipped || 0 } : {}),
        scanError: "",
        attempts: 0,
        staged: data,
        observedAt,
        observedRevision: source.configurationRevision || 0,
        // Atomically pass the durable, validated page to the pricing consumer.
        ...(role === "inventory" ? {
          status: "queued", due: observedAt, lease: null, leaseUntil: null,
        } : {}),
        offset: 0,
        sourceEtag: !job.page && !data.next ? data.etag : null,
        notModified: data.notModified === true,
      },
    });
    if (!saved.modifiedCount) return;
    if (role === "inventory") {
      wake("pricing");
      return;
    }
    job.staged = data;
    job.offset = 0;
  }
  // Re-evaluate every item, including unchanged drafts. A bounded transaction
  // commits listings, storefront records, events and progress together. Split a
  // bad batch until only the genuinely failing row is held for retry.
  async function processRange(i, end) {
    const rows = job.staged.rows.slice(i, end);
    const raw = rows[0];
    try {
      await mongoose.connection.transaction(async (session) => {
        await automation.checkpoint("catalogue", state, session);
        const locked = await Job.findOne({ ...fence(job), offset: i })
          .select("-staged -visited")
          .session(session);
        if (!locked) throw Error("Lease expired.");
        const batch = await loadBatch(rows, source, locked.mode, session);
        // A settings edit may land while the network read is in progress.
        // Discard the page rather than applying it under different terms.
        if (!await Connection.exists(revisionFilter(source)).session(session)) throw changed();
        if ((locked.mode === "activate" || job.staged.rechecking) && !isReady(batch.supplier)) {
          await Job.updateOne(fence(job), { $set: {
            active: false, status: "needs-review", staged: null, lease: null, leaseUntil: null,
            scanFinishedAt: new Date(), scanError: "Supplier or brand settings changed. Review the connection and retry.",
          } }, { session });
          return 0;
        }
        safety.init(locked, job.staged.guard);
        const verifiedDrafts = [];
        for (const [index, item] of rows.entries()) {
          const entry = batch.entries[index];
          const outcome = await applyItem(item, source, locked, session, batch, entry, job.staged.rechecking,
            job.staged.guard, i + index);
          if (outcome === "quarantined") continue;
          if (outcome === "duplicate") {
            if (locked.duplicates != null) locked.duplicates++;
            continue;
          }
          locked[outcome]++;
          locked.discovered++;
          if (outcome === "outOfScope") continue;
          const method = job.staged.method === "page" || job.staged.discoveryMethod === "sitemap" ||
            job.staged.rechecking ? "methodB" : "methodA";
          if (locked[method] != null) locked[method]++;
          // Associate the method with this observation, never with a private
          // preview of an existing listing or an approval of saved facts.
          if (entry.record?.lastSeen?.equals(locked._id))
            entry.record.importMethod = job.existingOnly ? undefined : method === "methodB" ? "page" : "bulk";
          if (locked.mode === "prepare") verifiedDrafts.push(entry.id);
          else if (outcome !== "review" || entry.validated) batch.successful.push(entry.id);
          let evidence;
          try {
            evidence = entry.evidence || require("./mrp").stats(item, source);
          } catch {
            // An invalid declaration cannot support an MRP claim.
          }
          progress.inspect(locked, item, evidence);
          if (evidence?.verified) locked.mrpVerified++;
          else if (source.mrpRequired && !evidence?.exempt) locked.mrpMissing++;
          if (entry.record && locked.mode !== "prepare")
            entry.record.mrpMissing = Boolean(source.mrpRequired && !evidence?.verified && !evidence?.exempt);
        }
        const eventRecords = await batch.flush();
        if (locked.mode !== "prepare") await safety.record(source, locked, batch, eventRecords, session);
        if (verifiedDrafts.length) await PreviewFailure.updateMany({
          ...verification.retryFilter(source, true), identity: { $in: verifiedDrafts },
        }, { $set: { open: false } }, { session });
        if (locked.leaseUntil <= Date.now()) throw Error("Lease expired.");
        locked.offset = end;
        locked.leaseUntil = new Date(Date.now() + 60000);
        await locked.save({ session });
        return batch.changed.length;
      }).then(changes => { if (changes) require("../publicSearch").markChanged(); });
    } catch (error) {
      if (
        error.errorLabels?.length ||
        error.name === "MongoServerSelectionError" ||
        error.code === "OWNER_PAUSED" || error.code === "SOURCE_CHANGED" || error.message === "Lease expired."
      )
        throw error;
      if (end > i + 1) {
        const middle = i + Math.floor((end - i) / 2);
        await processRange(i, middle);
        return processRange(middle, end);
      }
      await mongoose.connection.transaction(async (session) => {
        await automation.checkpoint("catalogue", state, session);
        // Invalid nested metadata cannot be allowed to break the error handler
        // and restart the same malformed row forever.
        const scalar = (v) => typeof v === "string" || Number.isSafeInteger(v);
        const message =
          plain([raw?.id, raw?.name, "Product"].find(scalar), 80) +
          ": " +
          plain(error.message, 200);
        const identity = failedKey(raw, source, job.page, i);
        const repeated = await retryStore(job).exists({
          connection: source._id, identity, job: job._id,
        }).session(session);
        const seen =
          !repeated &&
          (await Listing.exists({
            connection: source._id,
            externalId: identity,
            lastSeen: job._id,
          }).session(session));
        const update = await Job.updateOne(
          { ...fence(job), offset: i },
          {
            $inc: {
              offset: 1,
              failed: repeated ? 0 : 1,
              discovered: repeated || seen ? 0 : 1,
            },
            ...(repeated
              ? {}
              : { $push: { issues: { $each: [message], $slice: -20 } } }),
          },
          { session },
        );
        if (!update.modifiedCount) throw Error("Lease expired.");
        if (repeated) return;
        if (job.mode === "prepare") {
          await PreviewFailure.updateOne({ connection: source._id, identity }, { $set: {
            open: true, job: job._id, revision: source.configurationRevision, message,
          } }, { session, upsert: true });
          return;
        }
        const held = await Listing.updateOne(
          { ...(job.mode === "activate" ? activation.scope(source._id) :
            { connection: source._id }), externalId: identity },
          { $set: { verificationError: message } },
          { session },
        );
        // Malformed rows outside the approved catalogue can be reported on
        // this job but must never become candidates for an import retry.
        if (job.mode === "activate" && !held.matchedCount) return;
        const digest = crypto
          .createHash("sha256")
          .update(message)
          .digest("hex");
        const previous = await Failure.findOneAndUpdate(
          { connection: source._id, identity },
          { $set: { message, digest, open: true, job: job._id,
            identityReview: require("./identityReview").capture(error, raw, source) } },
          { session, upsert: true, returnDocument: "before" },
        );
        if (!previous?.open || previous.digest !== digest)
          await record(session, {
            connection: source._id,
            job: job._id,
            type: "product-error",
            message,
          });
      });
    }
  }
  // Keep the lease for a bounded group of transactions from one page.
  // Yield between commits and re-check the lease each time. Stop early for
  // expensive pages so the next brand and reservation checks get their turn.
  const until = Date.now() + 1200;
  const limit = Math.min(job.staged.rows.length, job.offset + 100);
  for (let i = job.offset; i < limit;) {
    const end = batchEnd(job.staged.rows, i, limit);
    await processRange(i, end);
    i = end;
    if (Date.now() >= until) break;
    if (i < limit) await new Promise((resolve) => setImmediate(resolve));
  }
  const current = await Job.findOne(fence(job)).select("-staged -visited").lean();
  if (!current) return;
  if (current.discoveryMethod === "sitemap" && (current.page < 4 || current.page % 10 === 0 || !job.staged.next)) {
    console.info("Sitemap checkpoint",JSON.stringify({key:require("./discoveryReport").key(source._id),
      reasons:current.discoveryReasons,page:current.page,candidates:current.expected,
      observedBatchVariants:job.staged.rows.reduce((n,r)=>n+(r.variants?.length||0),0),
      discovered:current.discovered, imported:current.imported, failed:current.failed,
      skipped:current.discoverySkipped, held:current.review, awaitingApproval:!!source.awaitingPublication}));
  }
  if (current.discoveryMethod==="sitemap" && (!job.staged.next || current.page % 50 === 3))
    await require("./discoveryReport").report(source).catch(()=>console.warn("Discovery audit deferred."));
  if (current.offset < job.staged.rows.length || job.staged.next) {
    const advance = current.offset === job.staged.rows.length;
    const wait = advance && !current.existingOnly ? 1000 : 0;
    const handoff = await Job.updateOne(fence(job), {
      $set: {
        status: "queued",
        lease: null,
        leaseUntil: null,
        // Only external pagination needs a delay between requests.
        due: new Date(Date.now() + wait),
        ...(advance
          ? {
              cursor: job.staged.next,
              staged: null,
              offset: 0,
              page: current.page + 1,
            }
          : {}),
      },
    });
    if (handoff.modifiedCount && advance) wake("inventory", wait);
    return;
  }
  const retry = current.mode === "retry" || current.verifyScope === "failed";
  const unresolved = retry && await retryStore(current).exists(
    verification.retryFilter(source, current.mode === "prepare"));
  const mismatch = !retry && current.expected != null && current.discovered !== current.expected;
  const empty = !retry && !current.discovered && !current.notModified;
  const partial = !!(current.difference?.held || current.discoverySkipped || mismatch || empty || unresolved || current.inspectionErrors);
  const issue = empty ? "empty" : current.pricingFailure ? "mrp-source" : partial || current.failed ? "partial" :
    current.mrpMissing ? "missing-mrp" : null;
  let scanFinishedAt;
  const committed = await mongoose.connection.transaction(async (session) => {
    await automation.checkpoint("catalogue", state, session);
    const catalogue = ["publish","import","activate"].includes(current.mode)
      ? await require("./publication").snapshot(source._id, session)
      : null;
    const noTargets = current.mode === "activate" &&
      current.discovered === current.outOfScope;
    const stillWaiting = noTargets || current.mode === "publish" &&
      !current.published && catalogue?.waiting > 0;
    scanFinishedAt = new Date();
    const done = await Job.updateOne(
      fence(job),
      {
        $set: {
          ...(catalogue ? { catalogue } : {}),
          ...await safety.summary(source, current, partial, session),
          issue, stage: current.pricingFailure ? "verification" : partial || current.failed ? current.stage : "complete",
          scanFinishedAt,
          ...(noTargets ? { scanError: "No approved linked storefront listings matched this check." } : {}),
          status: partial
            ? "partial"
            : current.pricingFailure || current.failed || current.review || stillWaiting
              ? "needs-review"
              : "completed",
          ...(partial
            ? {
                issues: [
                  ...current.issues,
                  current.difference?.held ? "Quarantined suspicious changes. Review the source and retry." :
                  unresolved ? "Some failed identities were not present in the refreshed source." :
                    current.inspectionErrors ? "Some product details could not be verified." :
                    current.discoverySkipped ? current.discoverySkipped+" catalogue entries could not be verified." : mismatch
                    ? "Unique product count differs from the supplied catalogue total."
                    : "No structured products found. Connect an authorized catalogue feed.",
                ],
              }
            : {}),
          active: false,
          staged: null,
          lease: null,
          leaseUntil: null,
        },
      },
      { session },
    );
    if (!done.modifiedCount) return;
    const latest = await Connection.findById(source._id).session(session);
    if (!latest || latest.paused || latest.configurationRevision !== source.configurationRevision)
      throw changed();
    if (!retry && !partial && !current.failed && current.inspectedProducts &&
        !current.activeOnly && !current.remaining && !current.existingOnly && !current.outOfScope) {
      const check = { type:current.previewConnection?"website":health.kind(source), platform:source.platform,
        revision:source.configurationRevision, checkedAt:scanFinishedAt, lastGoodAt:scanFinishedAt,
        stage:"complete",valid:true,fields:current.schemaSample };
      const update={};
      if(current.schemaSample?.length) Object.assign(update,{lastReadable:check,catalogueCheck:check});
      if(!current.pricingFailure) update.lastGoodVerification={
        at: scanFinishedAt, products: current.inspectedProducts, variants: current.inspectedVariants,
        verified: current.mrpVerified, missing: current.mrpMissing,
      };
      if(Object.keys(update).length) await Connection.updateOne(revisionFilter(source),{$set:update},{session});
    }
    if (current.mode === "prepare") {
      if (latest.mrpDraft) await Connection.updateOne(revisionFilter(source), { $set: {
        "mrpDraft.check": current.pricingFailure || partial || current.failed || retry ? "partial" : "complete",
      } }, { session });
      return;
    }
    if (retry) return;
    if (current.remaining || current.activeOnly) {
      if (latest.pendingSync || !latest.nextRun && latest.interval)
        await Connection.updateOne({_id:source._id},{$set:{nextRun:new Date(),pendingSync:false}},{session});
      return;
    }
    // 304 is a fresh verification for this single-page feed.
    if (
      !current.discovered &&
      current.notModified && current.sourceEtag &&
      !partial &&
      source.syncStock
    )
      await Listing.updateMany(
        {
          connection: source._id,
          inventory: { $exists: true },
          verificationError: { $not: { $gt: "" } },
        },
        { $set: { lastVerified: new Date() } },
        { session },
      );
    if ((partial || current.failed) && !latest.lastError)
      await record(session, {
        connection: source._id,
        job: job._id,
        type: "sync-incomplete",
        message: "Incomplete inventory check. Review the source and retry.",
      });
    await Connection.updateOne(
      { _id: source._id },
      {
        $set: {
          ...(!partial &&
          !current.failed &&
          current.mode !== "retry" &&
          source.syncStock
            ? { lastStockSync: new Date() }
            : {}),
          ...(!partial &&
          !current.failed &&
          current.mode !== "retry" &&
          source.syncPrice
            ? { lastPriceSync: new Date() }
            : {}),
          pendingSync: false,
          feedEtag:
            partial || current.failed || latest.pendingSync
              ? null
              : current.sourceEtag || null,
          ...(partial || current.failed
            ? { lastPartial: new Date() }
            : { lastSuccess: new Date() }),
          lastError: partial
            ? "Partial catalogue scan. Check import history."
            : current.failed
              ? "Products require review."
              : "",
          failures: 0,
          nextRun: latest.paused || empty
            ? null
            : latest.pendingSync
              ? new Date()
              : require("./inventory").afterCatalogue(latest,current),
        },
      },
      { session },
    );
    return true;
  });
  if (committed && !current.remaining && !current.activeOnly && source.syncStock && !["retry", "prepare"].includes(current.mode)) {
    try {
      const c = await Connection.findById(source._id)
        .select("lastStockSync lastPriceSync nextRun interval")
        .lean();
      const totals = await Listing.aggregate([
        { $match: { connection: source._id, discontinued: { $ne: true } } },
        {
          $group: {
            _id: { $ifNull: ["$inventory.state", "unknown"] },
            products: { $sum: 1 },
            soldVariants: { $sum: "$inventory.sold" },
            // Outcomes include unexpired checks from earlier jobs. Only an
            // attempt recorded on a listing inspected during this job is new.
            pageAttempts: { $sum: { $cond: [{ $and: [
              { $eq: ["$lastSeen", current._id] },
              { $gte: ["$source.pageMrp.attemptedAt", current.scanStartedAt ? +current.scanStartedAt : +scanFinishedAt + 1] },
              { $lte: ["$source.pageMrp.attemptedAt", +scanFinishedAt] },
            ] }, 1, 0] } },
            manufacturerChecks: { $sum: { $cond: [{ $and: [
              { $eq: ["$source.pageMrp.manufacturerRevision", require("./pageMrp").manufacturerRevision] },
              { $in: ["$source.pageMrp.outcome", ["evidence", "missing", "conflict"]] },
              { $gt: ["$source.pageMrp.expires", Date.now()] },
            ] }, 1, 0] } },
            ...Object.fromEntries(["evidence", "missing", "conflict", "failed"].map(outcome => [
              "page_" + outcome,
              { $sum: { $cond: [{ $eq: ["$source.pageMrp.outcome", outcome] }, 1, 0] } },
            ])),
            // Count actual publication decisions separately from missing
            // evidence. A partially approved listing can still take orders.
            blocked: { $sum: { $cond: [{ $eq: ["$publicationState", "blocked"] }, 1, 0] } },
            blockedByMrp: { $sum: { $cond: [{ $and: [
              { $eq: ["$publicationState", "blocked"] },
              { $eq: ["$problem", "A verified MRP is missing."] },
            ] }, 1, 0] } },
          },
        },
      ]);
      const outcomes = { evidence: 0, missing: 0, failed: 0, conflict: 0, unrecorded: 0 };
      for (const group of totals) {
        outcomes.unrecorded += group.products;
        for (const key of ["evidence", "missing", "failed", "conflict"]) {
          outcomes[key] += group["page_" + key] || 0;
          outcomes.unrecorded -= group["page_" + key] || 0;
          delete group["page_" + key];
        }
      }
      const measured = progress.snapshot(source, current, scanFinishedAt);
      console.info(
        "Inventory check finished",
        JSON.stringify({
          partial,
          sourceKey: require("./discoveryReport").key(source._id),
          failedIdentityRows: (current.issues || []).filter(m => /SKU reused|Conflicting source identity|conflicting Shopify|changed Shopify sibling/i.test(m)).length,
          inspectedProducts: measured.inspectedProducts,
          inspectedVariants: measured.inspectedVariants,
          inspectionErrors: current.inspectionErrors,
          elapsedMs: measured.elapsedMs,
          productsPerMinute: measured.productsPerMinute,
          queueMs: measured.startedAt && current.createdAt
            ? Math.max(0, Date.parse(measured.startedAt) - current.createdAt) : null,
          failed: current.failed,
          review: current.review,
          discovered: current.discovered,
          last: c.lastStockSync,
          price: c.lastPriceSync,
          newlyPublished: current.published || 0,
          repaired: current.repaired || 0,
          verified: current.mrpVerified || 0,
          missing: current.mrpMissing || 0,
          next: c.nextRun,
          interval: c.interval,
          pageOutcomes: outcomes,
          listingsWithFreshPageAttempt: totals.reduce((sum, x) => sum + (x.pageAttempts || 0), 0),
          validManufacturerChecks: totals.reduce((sum, x) => sum + (x.manufacturerChecks || 0), 0),
          totals,
        }),
      );
    } catch {
      console.warn("Inventory check metrics unavailable.");
    }
  }
}
// A permitted crawl delay can consume much of the minute-long lease before
// the second variant request even starts. Keep ownership while reading, with
// a hard stop so a hung request is still recoverable. Never renew a retired,
// replaced, paused, or expired lease. Staging uses the same fence.
async function readWithLease(job, reader, state) {
  const deadline = Date.now() + 180000;
  let timer, renewal, stopped = false;
  function schedule() {
    timer = setTimeout(() => {
      renewal = renew().catch(() => console.warn("Catalogue reader lease renewal deferred."));
    }, 20000);
    timer.unref?.();
  }
  async function renew() {
    const now = Date.now();
    if (now + 60000 > deadline || stopped) return;
    const { modifiedCount } = await Job.updateOne(
      { ...fence(job), staged: null },
      { $set: { leaseUntil: new Date(now + 60000) } },
    );
    if (modifiedCount && !stopped) schedule();
  }
  schedule();
  try {
    await processJob(job, reader, "inventory", state);
  } finally {
    stopped = true;
    clearTimeout(timer);
    await renewal;
  }
}
// Production uses independent polling loops. The combined mode also supports
// deterministic one-page CLI runs without changing lease/transaction rules.
async function tick(reader, role = "combined", state) {
  const now = new Date();
  if (role !== "pricing") {
    await verification.resume();
    const scheduled = { paused: { $ne: true }, nextRun: { $type: "date", $lte: now } };
    const earliest = filter => Connection.findOne(filter).sort({ nextRun: 1 }).select("nextRun").lean();
    let due = await earliest(scheduled);
    if (due) {
      // An administrator may be preparing or publishing a subset for hours.
      // Leave its due time intact while scheduling other brands behind it.
      const blocked = await Job.distinct("connection", {
        active: true, $or: [{ mode: { $in: ["prepare", "retry"] } }, { remaining: true }, { activeOnly: true }],
      });
      if (blocked.some(id => String(id) === String(due._id)))
        due = await earliest({ ...scheduled, _id: { $nin: blocked } });
    }
    if (due) {
      const queued = await enqueue(due._id);
      if (queued && !["prepare", "retry"].includes(queued.mode) && !queued.remaining && !queued.activeOnly)
        await Connection.updateOne(
          { _id: due._id, nextRun: due.nextRun },
          { $set: { nextRun: null } },
        );
    }
  }
  const job = await Job.findOneAndUpdate(
    {
      active: true,
      ...(role === "pricing" ? { staged: { $type: "object" } } :
        role === "inventory" ? { staged: null } : {}),
      $or: [
        { status: { $in: ["queued", "partial"] }, due: { $lte: new Date() } },
        { status: "running", leaseUntil: { $lt: now } },
      ],
    },
    {
      $min: { scanStartedAt: now },
      $set: {
        status: "running",
        lease: crypto.randomUUID(),
        leaseUntil: new Date(Date.now() + 60000),
      },
    },
    { sort: { due: 1 }, returnDocument: "after" },
  );
  if (!job) return false;
  try {
    if (role === "inventory") await readWithLease(job, reader, state);
    else await processJob(job, reader, role, state);
  } catch (e) {
    await mongoose.connection.transaction(async (session) => {
      if (e.code === "OWNER_PAUSED") {
        await Job.updateOne(fence(job), { $set: { status: "queued", lease: null, leaseUntil: null, due: new Date() } }, { session });
        return;
      }
      const held = await Job.findOne(fence(job)).session(session);
      if (!held) return;
      const source = await Connection.findById(job.connection).session(session);
      held.attempts = (held.attempts || 0) + 1;
      held.issue = verification.classify(e);
      if (e.code==="MRP_SOURCE") held.stage="verification";
      if (held.issue === "changed" || (source && held.observedRevision != null &&
          held.observedRevision !== source.configurationRevision)) {
        Object.assign(held, { active: false, status: "cancelled", issue: "changed",
          scanFinishedAt: new Date(), lease: null, leaseUntil: null, staged: null,
          scanError: "Connection settings changed. Refresh and retry." });
        await held.save({ session });
        return;
      }
      if (!source || job.mode === "prepare" || job.verifyScope === "failed") {
        // A private source test cannot mark the active connection stale. Count
        // retries per page, not by document version (which includes progress).
        const retry = Boolean(source && held.attempts < 3 && held.issue === "unreachable");
        held.scanError = plain(e.message,200);
        held.status = retry ? "queued" : "needs-review";
        held.active = retry;
        held.due = new Date(Date.now() + Math.max(30000 * (2 ** (held.attempts - 1)), e.retryAfterMs || 0));
        held.lease = null;
        held.leaseUntil = null;
        if (!retry && job.mode === "prepare" && source?.mrpDraft)
          await Connection.updateOne({_id:source._id},{$set:{"mrpDraft.check":"failed"}},{session});
        if (!held.active) {
          held.scanFinishedAt = new Date();
          held.staged = null;
        }
        await held.save({session});
        return;
      }
      source.failures++;
      source.lastError =
        e.httpStatus === 401 || e.httpStatus === 403
          ? "The brand denied catalogue access. Connect its authorized feed or read-only API credentials."
          : plain(e.message, 200);
      source.lastPartial = new Date();
      const delay = Math.max(
        e.retryAfterMs || 0,
        Math.min(3600000, 30000 * 2 ** Math.min(source.failures - 1, 7)),
      );
      const needsAccess = verification.stopped(held.issue);
      held.status =
        held.page || held.offset
          ? "partial"
          : needsAccess
            ? "connection-required"
            : "queued";
      if (needsAccess || held.attempts >= 4) {
        // Do not lock the admin out of a broken supplier connection forever.
        held.active = false;
        held.status = needsAccess ? "connection-required" : "needs-review";
        const next = nextRun(source.interval);
        source.nextRun = needsAccess || !next || source.paused ? null :
          new Date(Math.max(next.getTime(), Date.now() + delay));
      }
      if (source.platform === "shopify" && !source.lastSuccess)
        console.warn("Initial catalogue check",JSON.stringify({key:require("./discoveryReport").key(source._id),issue:require("./discoveryReport").problem(source.lastError),status:held.status,page:held.page,
          http:e.httpStatus,restricted:e.code==="ROBOTS_DENIED",attempt:held.attempts}));
      if(e.discoverySummary) Object.assign(held,e.discoverySummary);
      held.scanError = source.lastError;
      held.due = new Date(Date.now() + delay);
      held.lease = null;
      held.leaseUntil = null;
      if (!held.active) held.scanFinishedAt = new Date();
      await held.save({ session });
      await source.save({ session });
      if ([1, 3, 10].includes(source.failures))
        await record(session, {
          connection: source._id,
          job: job._id,
          type: "connection-failure",
          message: source.lastError,
        });
    });
  }
  return true;
}
module.exports = { tick, enqueue, readySupplier, reconcileStock, processJob };
