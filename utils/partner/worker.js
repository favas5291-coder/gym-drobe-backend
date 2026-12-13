"use strict";
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { isDeepStrictEqual } = require("node:util");
const {
  Connection,
  Listing,
  Job,
  Audit,
  Failure,
} = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const Supplier = require("../../models/Supplier");
const adapters = require("./adapters");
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
  isDeepStrictEqual(
    JSON.parse(JSON.stringify(a ?? null)),
    JSON.parse(JSON.stringify(b ?? null)),
  );
const fieldsOf = (doc, keys) =>
  Object.fromEntries(keys.map((k) => [k, doc.get(k)]));
async function enqueue(connection, mode = "sync", actor) {
  try {
    return await Job.create({
      connection,
      mode,
      active: true,
      status: "queued",
      due: new Date(),
      createdBy: actor,
    });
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
  return (
    supplier?.status === "active" &&
    supplier.verification?.status === "verified" &&
    supplier.fulfillment?.dispatchToCustomer === true
  );
}
function stockAt(fields, color, size) {
  if (color) return fields.variants?.[color]?.[size || "default"] ?? 0;
  if (size) return fields.variants?.[size] ?? 0;
  return fields.stock;
}
// Keep locally deducted stock outstanding until reflected in the next supplier snapshot.
function reconcileStock(fields, previous, actual) {
  if (!previous || !actual) return;
  let total = 0;
  for (const { color, size } of fields.variantPrices) {
    const outstanding = Math.max(
      0,
      stockAt(previous, color, size) - stockAt(actual, color, size),
    );
    const available = Math.max(0, stockAt(fields, color, size) - outstanding);
    if (color) fields.variants[color][size || "default"] = available;
    else if (size) fields.variants[size] = available;
    total += available;
  }
  fields.stock = total;
}
async function applyItem(raw, source, job, session) {
  const { canonicalUrl, manualMatches } = require("./identity");
  const canonical = raw.url ? canonicalUrl(raw.url, source.origin) : undefined;
  const id = String(raw?.id ?? canonical ?? raw?.sku ?? "").trim();
  if (!id || id.length > 2048) throw Error("Missing stable source identity.");
  if (
    job.mode === "retry" &&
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

  const identityKeys = [
    raw.sku,
    ...(Array.isArray(raw.variants) ? raw.variants.map((v) => v?.sku) : []),
  ]
    .filter(Boolean)
    .map((v) => "sku:" + plain(v, 100).toUpperCase());
  const identities = [
    { externalId: id },
    ...(canonical ? [{ canonical }] : []),
    ...(identityKeys.length ? [{ identityKeys: { $in: identityKeys } }] : []),
  ];
  const matches = await Listing.find({
    connection: source._id,
    $or: identities,
  })
    .limit(2)
    .session(session);
  if (matches.length > 1)
    throw Error("Conflicting source identity and canonical URL.");
  const row =
    matches[0] || new Listing({ connection: source._id, externalId: id });
  if (!matches.length && job.mode === "sync" && !source.importNew)
    return "skipped";

  // Preparation refreshes the private review snapshot only. Do not change
  // publication, checkout identity, verified inventory or price history.
  if (job.mode === "prepare") {
    if (
      !matches.length ||
      row.externalId !== id ||
      (row.canonical && canonical !== row.canonical)
    )
      return "duplicate";
    if (row.prepared?.job?.equals(job._id)) return "duplicate";
    row.prepared = { job: job._id, raw, at: new Date() };
    await row.save({ session });
    return "updated";
  }
  if (source.repairEnabled || job.mode === "publish") row.prepared = undefined;
  else if (row.prepared) {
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
  if (job.mode === "publish" && !matches.length) return "duplicate";
  const prior = row.source;
  let product = row.product
    ? await Product.findById(row.product)
        .select(
          "+supplier +partnerListing +meeshoProductLink +marketplaceAccount +marketplaceListing +marketplaceCommercial +fulfillment",
        )
        .session(session)
    : null;
  if (row.product && !product)
    throw Error("The linked product was removed. Review the listing.");
  if (
    matches.length &&
    row.externalId !== id &&
    (!canonical || row.canonical !== canonical)
  )
    throw Error(
      "SKU reused by a different source product. Review identity before merging.",
    );
  if (row.lastSeen?.equals(job._id)) {
    if (
      row.canonical !== canonical ||
      !same({ ...row.source, url: canonical }, { ...raw, url: canonical })
    )
      throw Error(
        "Conflicting entries identify the same product on this traversal.",
      );
    return "duplicate";
  }
  row.externalId = id;
  row.identityKeys = [...new Set(identityKeys)];
  row.canonical = canonical;
  row.lastSeen = job._id;
  if (raw.discontinued === true) {
    if (product?.isActive) {
      product.isActive = false;
      await product.save({ session });
    }
    const alreadyDiscontinued = row.discontinued;
    row.discontinued = true;
    row.verificationError = "";
    row.lastVerified = new Date();
    row.source = raw;
    await row.save({ session });
    if (!alreadyDiscontinued)
      await record(session, {
        connection: source._id,
        listing: row._id,
        job: job._id,
        type: "discontinued",
        message: "Partner explicitly confirmed discontinuation.",
      });
    return "updated";
  }
  if (!product && canonical) {
    const candidates = await manualMatches(Product, canonical, session);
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
      await row.save({ session });
      return row.problem ? "review" : "skipped";
    }
  }
  let fields, pricingDetails;
  try {
    ({ fields, pricingDetails } = normalized(raw, source, row.overrides));
  } catch (error) {
    if (product) throw error;
    row.source = raw;
    row.problem = plain(error.message, 200);
    if (
      source.syncStock &&
      (raw.variants || [raw])?.some?.(
        (v) => typeof v?.availability === "boolean",
      )
    ) {
      const inv = require("./inventory").availabilityOnly(raw, row.inventory);
      if (inv) {
        const { changes, restock, ...availability } = inv;
        const full = inv.state === "out" && row.inventory?.state !== "out";
        if (full || changes.length) {
          await record(session, {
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
        row.lastVerified = new Date();
      }
    }
    await row.save({ session });
    return "review";
  }
  const first = !product;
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
  const before = fieldsOf(product, [...Object.keys(fields), "isActive"]);
  // Treat a manual change to any price component as one protected price group.
  const editedPrice =
    !first &&
    row.overrides?.price == null &&
    row.applied?.fields &&
    PRICE.some((k) => !same(product.get(k), row.applied.fields[k]));
  const updatePrice = source.syncPrice && !editedPrice;
  if (!first && !updatePrice) {
    for(const offer of fields.variantPrices){
      const saved=product.variantPrices?.find(x=>x.size===offer.size&&x.color===offer.color);
      if(offer.mrpUnitAmount!=null && (saved?.customerUnitAmount??Math.round(product.price*100))>offer.mrpUnitAmount)
        throw Error("Protected price exceeds the current MRP.");
    }
  }
  // Stock and prices share variant identities. A disabled sync never changes the other's mapping.
  if (
    !first &&
    (!updatePrice || !source.syncStock) &&
    (!same(fields.sizes, product.sizes) || !same(fields.colors, product.colors))
  )
    throw Error(
      "Variant options changed while stock or price synchronization was disabled.",
    );
  const upstreamStock = structuredClone({
    stock: fields.stock,
    variants: fields.variants,
  });
  if (!first && source.syncStock)
    reconcileStock(fields, row.applied?.sourceStock, product);
  // Repeated positive snapshots cannot release a locally committed unit.
  for (const v of fields.availabilityOptions || []) {
    const prior = product.availabilityOptions?.find(
      (o) => o.color === v.color && o.size === v.size,
    );
    if (prior?.available && prior.remaining === 0 && row.applied?.statusSales)
      v.remaining = 0;
  }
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
      !same(product.get(key), row.applied.fields[key]) &&
      !(PRICE.includes(key) && row.overrides?.price != null)
    )
      continue;
    product.set(key, value);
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
    product.offerUntil = until;
  }
  product.meeshoProductLink = canonical;
  if (raw.inventoryUrl) secureUrl(raw.inventoryUrl, source.origin);
  const mrpVerified =
    !source.mrpRequired || require("./mrp").exempt(source,raw) ||
    fields.variantPrices.every((v) => v.mrpUnitAmount != null);
  const statusBlocked =
    fields.availabilityOptions?.length && !source.statusSales;
  const eligible = Boolean(
    !statusBlocked &&
    mrpVerified &&
    raw.inventoryUrl &&
    raw.fulfillmentReady === true &&
    (await readySupplier(source.supplier, session)),
  );
  if (!eligible || row.overrides?.unpublish) product.isActive = false;
  else if (
    !row.publicationHold &&
    (source.autoPublish || job.mode === "publish") &&
    (first || !row.applied?.everPublished)
  )
    product.isActive = true;
  const supplier = await Supplier.findById(source.supplier)
    .select("+marketplaceAccount")
    .session(session)
    .lean();
  let reason = "";
  if (statusBlocked)
    reason = "Confirm single-unit fulfilment or connect a quantity feed.";
  else if (!mrpVerified) reason = "A verified MRP is missing.";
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
        fields: fieldsOf(product, Object.keys(fields)),
        raw,
        source,
        session,
      }))
    )
      reason =
        "Check the supplier account, accepted terms, authorized brand and category.";
  }
  if (reason) product.isActive = false;
  if (first || product.isModified()) await product.save({ session });
  const after = fieldsOf(product, [...Object.keys(fields), "isActive"]);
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
      (row.overrides?.unpublish
        ? "Unpublished by administrator."
        : "Automatic publication is off or the listing was manually unpublished.");
  row.source = raw;
  row.discontinued = false;
  if (first || source.syncStock) {
    row.lastVerified = new Date();
    row.verificationError = "";
    const status =
      fields.availabilityOptions?.length === fields.variantPrices.length &&
      require("./inventory").availabilityOnly(raw, row.inventory);
    const { inventory, changes, restocked } = status
      ? {
          inventory: { ...status, changes: undefined, restock: undefined },
          changes: status.changes,
          restocked: status.restock,
        }
      : snapshot(after, row.inventory);
    const priorState = row.inventory?.state;
    row.inventory = inventory;
    const event = async (type, detail) =>
      record(session, {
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
  const tracked = { ...row.applied?.fields };
  for (const key of Object.keys(managed)) tracked[key] = after[key];
  row.applied = {
    fields: tracked,
    statusSales: source.statusSales,
    sourceStock:
      source.syncStock || first ? upstreamStock : row.applied?.sourceStock,
    everPublished: Boolean(product.isActive || row.applied?.everPublished),
  };
  await row.save({ session });
  const changed = !same(before, after);
  if (!first && changed) {
    const oldPrice = Number(before.price);
    if (oldPrice > 0 && Math.abs(after.price - oldPrice) / oldPrice >= 0.25)
      await record(session, {
        connection: source._id,
        job: job._id,
        listing: row._id,
        type: "large-price-change",
        message: plain(raw.name),
      });
    if (
      before.stock > 0 &&
      (after.stock === 0 ||
        Math.abs(after.stock - before.stock) > Math.max(10, before.stock * 0.5))
    )
      await record(session, {
        connection: source._id,
        job: job._id,
        listing: row._id,
        type: "stock-change",
        message: plain(raw.name),
      });
  }
  if (
    (first || changed) &&
    pricingDetails?.some((p) => p.profitPaise != null && p.profitPaise <= 0)
  ) {
    await record(session, {
      connection: source._id,
      job: job._id,
      listing: row._id,
      type: "margin-warning",
      message:
        plain(raw.name) + " · One or more options have no positive net margin.",
    });
  }
  const expenses = row.overrides?.expenses;
  if (
    expenses &&
    (first || changed) &&
    require("./pricing").estimateProfit(
      Math.round(after.price * 100),
      expenses,
    ) < 0
  )
    await record(session, {
      connection: source._id,
      job: job._id,
      listing: row._id,
      type: "negative-margin",
      message: plain(raw.name),
    });
  if (first || changed || !same(prior, raw))
    await record(session, {
      connection: source._id,
      listing: row._id,
      job: job._id,
      type: first ? "imported" : "updated",
      before: first ? null : before,
      after,
      message: plain(raw.name),
    });
  if (!eligible && first)
    await record(session, {
      connection: source._id,
      listing: row._id,
      job: job._id,
      type: "supplier-review",
      message:
        "Check MRP policy, live inventory and verified supplier dispatch before publication.",
    });
  if (product.isActive && !before.isActive) job.published++;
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
async function processJob(job, reader) {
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
  if (job.mode === "prepare" && !source.platform)
    throw Error("Connect the brand before verifying prices.");
  if (job.mode === "prepare") {
    source.repairEnabled = true;
    if (source.mrpDraft) source.mrpPolicy=source.mrpDraft;
  }
  await require("./mrpFeed").attach(source,{job});
  if (!job.staged) {
    if (!source.platform) {
      Object.assign(source, await adapters.detect(source, reader));
      await source.save();
    }
    if (!source.logoCheckedAt) {
      let candidate;
      try {
        const probe = (url, image) =>
          require("./crawl").fetchPage(
            source,
            url,
            image ? ["image/png", "image/jpeg", "image/webp"] : ["text/html"],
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
        { _id: source._id },
        {
          $set: { logoCheckedAt: new Date(), logoCandidate: candidate || null },
        },
      );
    }
    const data = await adapters.page(
      source,
      job.cursor,
      reader,
      job.mode === "sync" && !job.page && !source.autoOffers && !source.mrpPolicy
        ? source.feedEtag
        : null,
    );
    if (
      !job.page &&
      !source.brand &&
      data.rows[0]?.brand &&
      source.name === new URL(source.origin).hostname
    ) {
      const name = plain(data.rows[0].brand, 100);
      await Connection.updateOne({ _id: source._id }, { $set: { name } });
    }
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
    const saved = await Job.updateOne(fence(job), {
      ...(nextDigest ? { $push: { visited: nextDigest } } : {}),
      $set: {
        ...(Number.isSafeInteger(data.total) ? { expected: data.total } : {}),
        scanError: "",
        staged: data,
        offset: 0,
        sourceEtag: !job.page && !data.next ? data.etag : null,
      },
    });
    if (!saved.modifiedCount) return;
    job.staged = data;
    job.offset = 0;
  }
  // One transaction per row makes publication, history and checkpoint atomic.
  for (
    let i = job.offset;
    i < Math.min(job.staged.rows.length, job.offset + 25);
    i++
  ) {
    const raw = job.staged.rows[i];
    try {
      await mongoose.connection.transaction(async (session) => {
        const locked = await Job.findOne(fence(job))
          .select("-staged -visited")
          .session(session);
        if (!locked || locked.offset !== i) throw Error("Lease expired.");
        const outcome = await applyItem(raw, source, locked, session);
        if (outcome !== "duplicate" && outcome !== "review")
          await Failure.updateOne(
            {
              connection: source._id,
              identity: String(
                raw.id ??
                  (raw.url
                    ? require("./identity").canonicalUrl(raw.url, source.origin)
                    : raw.sku),
              ),
              open: true,
            },
            { $set: { open: false } },
            { session },
          );
        if (outcome !== "duplicate") {
          locked[outcome]++;
          locked.discovered++;
          try {
            if (require("./mrp").stats(raw,source).verified) locked.mrpVerified++;
            else locked.mrpMissing++;
          } catch { locked.mrpMissing++; }
        }
        locked.offset++;
        locked.leaseUntil = new Date(Date.now() + 60000);
        await locked.save({ session });
      });
    } catch (error) {
      if (
        error.errorLabels?.length ||
        error.name === "MongoServerSelectionError" ||
        error.message === "Lease expired."
      )
        throw error;
      await mongoose.connection.transaction(async (session) => {
        const message =
          plain(raw?.id || raw?.name || "Product", 80) +
          ": " +
          plain(error.message, 200);
        let identity = String(
          raw?.id ?? raw?.sku ?? raw?.url ?? "page-" + job.page + "-" + i,
        ).slice(0, 2048);
        if (!raw?.id && raw?.url) {
          try {
            identity = require("./identity").canonicalUrl(
              raw.url,
              source.origin,
            );
          } catch {
            /* The invalid URL is itself the failure key. */
          }
        }
        const repeated = await Failure.exists({
          connection: source._id,
          identity,
          job: job._id,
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
        await Listing.updateOne(
          { connection: source._id, externalId: identity },
          { $set: { verificationError: message } },
          { session },
        );
        const digest = crypto
          .createHash("sha256")
          .update(message)
          .digest("hex");
        const previous = await Failure.findOneAndUpdate(
          { connection: source._id, identity },
          { $set: { message, digest, open: true, job: job._id } },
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
  const current = await Job.findOne(fence(job)).lean();
  if (!current) return;
  if (current.offset < current.staged.rows.length || current.staged.next) {
    const advance = current.offset === current.staged.rows.length;
    await Job.updateOne(fence(job), {
      $set: {
        status: "queued",
        lease: null,
        leaseUntil: null,
        due: new Date(Date.now() + (advance ? 1000 : 0)),
        ...(advance
          ? {
              cursor: current.staged.next,
              staged: null,
              offset: 0,
              page: current.page + 1,
            }
          : {}),
      },
    });
    return;
  }
  const mismatch =
    current.mode !== "retry" &&
    current.expected != null &&
    current.discovered !== current.expected;
  const partial =
    mismatch ||
    (current.mode !== "retry" &&
      !current.discovered &&
      !current.sourceEtag &&
      current.expected !== 0);
  await mongoose.connection.transaction(async (session) => {
    const done = await Job.updateOne(
      fence(job),
      {
        $set: {
          status: partial
            ? "partial"
            : current.failed || current.review
              ? "needs-review"
              : "completed",
          ...(partial
            ? {
                issues: [
                  ...current.issues,
                  mismatch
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
    if (current.mode === "prepare") {
      if(latest.mrpDraft) await Connection.updateOne({_id:source._id},{"$set":{"mrpDraft.check":partial||current.failed?"partial":"complete"}},{session});
      return;
    }
    // 304 is a fresh verification for this single-page feed.
    if (
      !current.discovered &&
      current.sourceEtag &&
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
          nextRun: latest.paused
            ? null
            : latest.pendingSync
              ? new Date()
              : require("./inventory").afterScan(
                  latest.interval,
                  current.createdAt,
                ),
        },
      },
      { session },
    );
  });
  if (source.syncStock && !["retry", "prepare"].includes(current.mode)) {
    try {
      const c = await Connection.findById(source._id)
        .select("lastStockSync nextRun interval")
        .lean();
      const totals = await Listing.aggregate([
        { $match: { connection: source._id, discontinued: { $ne: true } } },
        {
          $group: {
            _id: { $ifNull: ["$inventory.state", "unknown"] },
            products: { $sum: 1 },
            soldVariants: { $sum: "$inventory.sold" },
          },
        },
      ]);
      console.info(
        "Inventory check finished",
        JSON.stringify({
          partial,
          failed: current.failed,
          review: current.review,
          discovered: current.discovered,
          last: c.lastStockSync,
          next: c.nextRun,
          interval: c.interval,
          totals,
        }),
      );
    } catch {
      console.warn("Inventory check metrics unavailable.");
    }
  }
}
async function tick(reader) {
  const now = new Date();
  const due = await Connection.findOne({
    paused: { $ne: true },
    nextRun: { $type: "date", $lte: now },
  }).sort({ nextRun: 1 });
  if (due) {
    const scheduled = await enqueue(due._id);
    if (scheduled.mode !== "prepare")
      await Connection.updateOne(
        { _id: due._id, nextRun: due.nextRun },
        { $set: { nextRun: null } },
      );
  }
  const job = await Job.findOneAndUpdate(
    {
      active: true,
      $or: [
        { status: { $in: ["queued", "partial"] }, due: { $lte: new Date() } },
        { status: "running", leaseUntil: { $lt: now } },
      ],
    },
    {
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
    await processJob(job, reader);
  } catch (e) {
    await mongoose.connection.transaction(async (session) => {
      const held = await Job.findOne(fence(job)).session(session);
      if (!held) return;
      const source = await Connection.findById(job.connection).session(session);
      if (job.mode==="prepare"){
        // A private source test cannot mark the active connection stale.
        const retry=(held.__v||0)<3 && e.retryAfterMs;
        held.scanError=plain(e.message,200);
        held.status=retry?"queued":"needs-review";
        held.active=!!retry; held.due=new Date(Date.now()+Math.max(30000,e.retryAfterMs||0));
        held.lease=null;held.leaseUntil=null;
        if(source.mrpDraft)await Connection.updateOne({_id:source._id},{$set:{"mrpDraft.check":"failed"}},{session});
        await held.save({session});return;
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
      const needsAccess =
        [401, 403].includes(e.httpStatus) ||
        /authorized feed|partner feed|crawl permission/i.test(source.lastError);
      held.status =
        held.page || held.offset
          ? "partial"
          : needsAccess
            ? "connection-required"
            : "queued";
      if (needsAccess) {
        held.active = false;
        source.nextRun = nextRun(source.interval);
      }
      held.scanError = source.lastError;
      held.due = new Date(Date.now() + delay);
      held.lease = null;
      held.leaseUntil = null;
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
