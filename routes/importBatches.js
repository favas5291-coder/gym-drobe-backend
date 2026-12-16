"use strict";
const { createHash } = require("node:crypto");
const mongoose = require("mongoose");
const { Audit, Batch, Connection, Job, Listing } = require("../models/PartnerImport");
const Product = require("../models/Product");

// This is deliberately an allow-list, never a blanket write of a historical
// product. Variant identity, quantities, payment data and price evidence are
// owned by other ledgers. Old commercial terms must be checked again.
const content = new Set(["name", "category", "subcategory", "description", "material",
  "gender", "images", "image", "videoUrl", "highlights", "careInstructions",
  "specifications", "whatsIncluded", "isNewArrival"]);
const terms = new Set(["price", "variantPrices", "discount", "variantSkus",
  "sizes", "colors", "brand", "isActive", "catalogueOnly"]);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const validId = id => typeof id === "string" && /^[a-f0-9]{24}$/i.test(id);
const conflict = message => Object.assign(Error(message), { status: 409 });

function plan(event, row, product, source) {
  // Mongoose can minimize an empty specifications map to an absent property.
  const fields = Object.keys(event.after || {}).filter(k => k === "specifications"
    ? !same(event.before?.[k] || {}, event.after[k] || {})
    : !same(event.before?.[k], event.after[k]));
  const result = { name: product?.name || "Unlinked product", restore: [], protected: [], hold: false };
  if (!row || !product || !event.job || String(event.job) !== String(row.lastSeen) ||
      String(product.partnerListing) !== String(row._id) || String(product.supplier) !== String(source.supplier) ||
      product.partnerArchived || row.publicationState === "protected" || row.overrides?.unpublish) {
    result.protected = ["Later verification, hold or changed link"];
    return result;
  }
  const matches = k => same(product[k], event.after[k]);
  // Keep the image and gallery consistent if an editor touched either.
  const mediaChanged = ["image", "images"].some(k => k in event.after && !matches(k));
  for (const field of fields) {
    if (event.before && content.has(field) && matches(field) &&
        !(mediaChanged && ["image", "images"].includes(field))) result.restore.push(field);
    else result.protected.push(field);
  }
  // Hiding a new listing keeps the product identity, reservations and reviews
  // intact. A later operator's price or publication decision always wins.
  const changedTerms = fields.filter(k => terms.has(k));
  result.hold = !!((!event.before || changedTerms.length) && !row.publicationHold &&
    row.overrides?.price == null && matches("isActive") && matches("catalogueOnly") &&
    changedTerms.every(matches));
  return result;
}

async function preview(source, batch, session) {
  const connection = source._id;
  const events = await Audit.find({ connection, _id: { $in: batch.events },
    type: { $in: ["imported", "updated"] } }).sort({ _id: 1 }).session(session).lean();
  const listings = await Listing.find({ connection, _id: { $in: events.map(e => e.listing) } })
    .select("product lastSeen publicationState publicationHold overrides __v updatedAt").session(session).lean();
  const byId = new Map(listings.map(row => [String(row._id), row]));
  const products = await Product.find({ _id: { $in: listings.map(l => l.product).filter(Boolean) } })
    .select("+partnerListing +supplier +partnerArchived").session(session).lean();
  const byProduct = new Map(products.map(p => [String(p._id), p]));
  const work = events.map(event => {
    const row = byId.get(String(event.listing));
    const product = byProduct.get(String(row?.product));
    return { event, row, product, action: plan(event, row, product, source) };
  });
  const rows = work.map(item => item.action);
  const token = createHash("sha256").update(JSON.stringify([
    source._id, source.configurationRevision, source.paused, batch._id, batch.undone,
    work.map(({ event, row, product, action }) => [event._id, row?.__v, row?.updatedAt,
      product?._id, product?.__v, product?.updatedAt, action]),
  ])).digest("hex");
  const reason = batch.undone ? "Batch already reversed." :
    batch.revision != null && batch.revision !== source.configurationRevision ? "Connection settings changed." :
    !source.paused ? "Pause the connection before rollback." :
    events.length !== batch.events.length ? "The change record is incomplete." :
    !rows.some(r => r.restore.length || r.hold) ? "No reversible fields remain." : "";
  return { work, preview: { rows, token, canUndo: !reason, reason } };
}

async function reverse(req, bad, single = false) {
  const { id, batch, event } = req.params;
  if (!validId(id) || !validId(single ? event : batch)) throw bad("Choose a valid change.");
  const actor = req.user._id;
  const response = await mongoose.connection.transaction(async session => {
    const source = await Connection.findOneAndUpdate({ _id: id, paused: true },
      { $unset: { feedEtag: 1 }, $set: { pendingSync: true } }, { session, returnDocument: "after" });
    if (!source) throw bad("Pause the connection before rollback.");
    const record = single ? { events: [event] } :
      await Batch.findOne({ connection: id, _id: batch }).session(session);
    if (!record) throw bad("Choose a saved batch.");
    const result = await preview(source, record, session);
    // The older single-change action has no diff preview. Refuse a stale
    // event in full, including edits to fields untouched by that import.
    if (single) {
      const item = result.work[0];
      if (!item?.product || !item.event.after) throw bad("Choose a product change.");
      if (Object.entries(item.event.after).some(([key, value]) =>
        key === "specifications" ? !same(item.product[key] || {}, value || {}) : !same(item.product[key], value)))
        throw bad("Product changed subsequently. Review the later revision.");
    }
    if (!result.preview.canUndo) throw conflict(result.preview.reason);
    if (!single && req.body?.token !== result.preview.token)
      throw conflict("The batch changed. Review the latest preview.");
    const sums = { restored: 0, protected: 0, held: 0 };
    for (const { action, row, product, event: change } of result.work) {
      sums.protected += action.protected.length;
      if (!action.hold && !action.restore.length) continue;
      const set = {}, unset = {};
      for (const field of action.restore) {
        if (change.before[field] === undefined) unset[field] = 1;
        else set[field] = change.before[field];
      }
      if (action.hold) {
        set.isActive = false;
        set.catalogueOnly = false;
        await Listing.updateOne({ _id: row._id, connection: id }, { $set: {
          publicationHold: true, publicationState: "approval", reversedAt: new Date(),
          verificationError: "Refresh price and inventory following rollback.",
          problem: "Import reversed. Review the source before releasing.",
        }, $inc: { __v: 1 } }, { session });
        sums.held++;
      }
      // A focused update avoids touching variants through document save hooks.
      const updated = await Product.updateOne({ _id: product._id, partnerListing: row._id },
        { $set: set, $unset: unset, $inc: { __v: 1 } }, { session, runValidators: true });
      if (!updated.matchedCount) throw conflict("The product link changed. Refresh the preview.");
      const check = await Product.findById(product._id).session(session).lean();
      if (!check || Object.keys(set).some(k => !same(check[k], set[k])) ||
          Object.keys(unset).some(k => check[k] !== undefined) ||
          ["variants", "stock", "price", "variantPrices"].some(k => !same(product[k], check[k])))
        throw conflict("Restored fields failed verification. No changes applied.");
      sums.restored += action.restore.length;
      const fields = [...Object.keys(set), ...Object.keys(unset)];
      const pick = doc => Object.fromEntries(fields.map(k => [k, doc[k] ?? null]));
      await Audit.create([{ connection: id, listing: row._id, job: change.job,
        actor, type: "rollback", message: String(change._id), before: pick(product), after: pick(check) }], { session });
    }
    if (!single) {
      record.undone = new Date();
      record.actor = actor;
      await record.save({ session });
    }
    return sums;
  });
  require("../utils/publicSearch").markChanged();
  return response;
}

module.exports = function mount(router, handle, bad) {
  router.get("/:id/import-batches", handle(async req => {
    const connection = req.params.id;
    if (!validId(connection)) throw bad("Select a brand connection.");
    const [records, latest] = await Promise.all([
      Batch.find({ connection }).sort({ _id: -1 }).limit(20).select("-events -actor").lean(),
      Job.findOne({ connection, "difference.full": true }).sort({ _id: -1 }).select("difference").lean(),
    ]);
    return {
      batches: records.map(({ _id, job, at, mode, added, changed, unchanged, held, undone }) =>
        ({ id: _id, job, at, mode, added, changed, unchanged, held, undone: !!undone })),
      difference: latest?.difference || null,
    };
  }));
  router.get("/:id/import-batches/:batch", handle(async req => {
    const { id, batch } = req.params;
    if (!validId(id) || !validId(batch)) throw bad("Choose a valid batch.");
    const source = await Connection.findById(id).lean();
    const record = await Batch.findOne({ _id: batch, connection: id }).lean();
    if (!record || !source) throw bad("Choose a saved batch.");
    return { preview: (await preview(source, record, null)).preview };
  }));
  router.post("/:id/import-batches/:batch/undo", handle(req => reverse(req, bad)));
};
module.exports.undoEvent = (req, bad) => reverse(req, bad, true);
module.exports.plan = plan;
