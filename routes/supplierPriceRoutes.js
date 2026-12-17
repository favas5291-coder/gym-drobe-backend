"use strict";
const express = require("express");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const Request = require("../models/SupplierPriceRequest");
const { Listing, Connection, Audit } = require("../models/PartnerImport");
const { plain } = require("../utils/partner/product");
const { secureUrl } = require("../utils/partner/access");
const mrp = require("../utils/partner/mrp");
const feed = require("../utils/partner/mrpFeed");
const { canonicalUrl } = require("../utils/partner/identity");
const { validGtin } = require("../utils/marketing/feed");

const hash = (token) => createHash("sha256").update(token).digest("hex");
const day = 86400000;
const keyPattern = /^[pv]_[A-Za-z0-9_:/-]{1,180}$/;
const clean = (v) =>
  typeof v === "string" || typeof v === "number" ? plain(v) : "";

function link(value, source, photo = false) {
  if (typeof value !== "string" || !value) return "";
  try {
    const url = new URL(secureUrl(new URL(value, source.origin)));
    if (
      url.origin !== new URL(source.origin).origin &&
      !(
        photo &&
        url.hostname === "cdn.shopify.com" &&
        /^shopify/.test(source.platform)
      )
    )
      return "";
    // Do not forward private feed paths, signed query parameters or credentials.
    if (
      source.feed &&
      new URL(source.feed, source.origin).pathname === url.pathname
    )
      return "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

// A stripped query might change product identity. When a link cannot be
// shared and matched unchanged, let the exact product and option keys stand.
function evidenceLink(listing, raw, source) {
  const url = link(listing.canonical || raw.url, source);
  if (!url || !raw.url) return "";
  try {
    const canonical = canonicalUrl(url, source.origin);
    return [raw.url, listing.canonical || raw.url].every(
      (value) => canonicalUrl(value, source.origin) === canonical,
    ) ? canonical : "";
  } catch {
    return "";
  }
}

// Allowlist public product attributes only. Refuse repeated variant IDs even
// when one holder of that ID is already priced.
async function missing(source, listings, report) {
  const rows = [],
    seen = new Set(),
    seenProducts = new Set(),
    duplicateProducts = new Set(),
    duplicates = new Set();
  const identity = (id) => mrp.shopifyId(id, "ProductVariant", source.platform);
  const productId = (id) => mrp.shopifyId(id, "Product", source.platform);
  const barcodeCounts = report?.barcodes ? new Map() : null;
  const barcodeText = value => typeof value === "string" || Number.isSafeInteger(value)
    ? String(value).trim() : "";
  // Use the same identifier precedence as the incoming supplier feed. Never
  // copy a parent identifier onto its sizes or trust conflicting aliases.
  const barcode = (v) => {
    const value = v.barcode ?? v.gtin ?? v.ean;
    if (value == null || value === "") return;
    const code = barcodeText(value);
    if (validGtin(code) && !/^0+$/.test(code) &&
        [v.barcode, v.gtin, v.ean].every(x => x == null || x === "" || barcodeText(x) === code))
      return code;
    return "";
  };
  const exclude = (count = 1) => {
    if (report) report.excluded += count;
  };
  for await (const listing of listings) {
    const external = productId(listing.externalId);
    if (seenProducts.has(external)) duplicateProducts.add(external);
    seenProducts.add(external);
    // A preparation job can contain an unapplied MRP or a different variant
    // set. Use the linked storefront listing for the current evidence export.
    // Keep the supplier draft workflow and unlinked imports unchanged.
    const current = Boolean(report && listing.product);
    const raw = current ? listing.source : listing.prepared?.raw || listing.source;
    if (!raw || (raw.variants != null && !Array.isArray(raw.variants)) ||
        raw.variants?.length === 0) {
      if (report) report.incomplete++;
      continue;
    }
    // Check collisions against the whole catalogue, including options with
    // an existing MRP that will never appear in this request.
    if (barcodeCounts) for (const v of raw.variants || [raw]) {
      // GTIN-12 and zero-padded GTIN-14 can refer to the same item.
      // Compare these for collisions only. Export the exact source string.
      const codes = new Set([v?.barcode, v?.gtin, v?.ean]
        .map(barcodeText).filter(validGtin).map(code => code.padStart(14, "0")));
      for (const code of codes) barcodeCounts.set(code, (barcodeCounts.get(code) || 0) + 1);
    }
    for (const v of raw.variants || []) {
      if (!v?.id) continue;
      const key = identity(v.id);
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
    if (report && listing.prepared?.raw && Array.isArray(listing.source?.variants)) {
      const staged = listing.prepared.raw.variants;
      const present = new Set((Array.isArray(staged) ? staged : []).map(v => identity(v?.id)));
      if (listing.source.variants.some(v => !present.has(identity(v?.id))) ||
          (current && present.size !== listing.source.variants.length))
        report.incomplete++;
    }
    if (
      listing.discontinued ||
      listing.publicationState === "excluded" ||
      listing.overrides?.unpublish ||
      raw.discontinued ||
      !source.mrpRequired ||
      mrp.exempt(source, raw)
    )
      continue;
    const key = "p_" + listing.externalId;
    if (!keyPattern.test(key) || !listing.externalId ||
        (raw.id != null && productId(raw.id) !== external)) {
      exclude(raw.variants?.length || 1);
      continue;
    }
    let resolved;
    try {
      resolved = mrp.resolve(raw, source);
    } catch {
      exclude(raw.variants?.length || 1);
      continue;
    }
    const photos = new Map();
    if (Array.isArray(raw.colorImages)) {
      for (const group of raw.colorImages) {
        const color = clean(group?.color);
        const image = link(group?.images?.[0], source, true);
        if (color && image) photos.set(color, photos.has(color) ? null : image);
      }
    }
    const variants = [];
    const conflicts = new Set(Array.isArray(raw.pageMrp?.conflicts)
      ? raw.pageMrp.conflicts.map(identity) : []);
    for (const v of resolved.variants || [resolved]) {
      if (v.mrp > 0) continue;
      const id = resolved.variants ? "v_" + v.id : key;
      if (!keyPattern.test(id) || id === "v_undefined" ||
          (report && (conflicts.has(identity(v.id)) ||
            clean(v.sku) !== String(v.sku ?? "").trim())) ||
          (resolved.variants && (!v.id ||
            (typeof v.id !== "string" && !Number.isSafeInteger(v.id))))) {
        exclude();
        continue;
      }
      const size = clean(v.size),
        color = clean(v.color);
      variants.push({
        key: resolved.variants ? id : "v_undefined",
        sku: clean(v.sku),
        ...(barcodeCounts ? { barcode: barcode(v) } : {}),
        color,
        ...(photos.get(color) ? { image: photos.get(color) } : {}),
        size,
        option: [color, size].filter(Boolean).join(" "),
      });
    }
    if (variants.length)
      rows.push({
        key,
        // Never offer a shared declaration for an incomplete or partly
        // priced product. Recheck the count after removing duplicate IDs.
        ...(report && Array.isArray(raw.variants) && raw.variants.length > 1 &&
          raw.id != null && !conflicts.size ? { expectedOptions: raw.variants.length } : {}),
        name: clean(raw.name),
        url: report ? evidenceLink(listing, raw, source) : link(listing.canonical || raw.url, source),
        image: link(raw.images?.[0] || raw.image, source, true),
        variants,
      });
  }
  for (const row of rows)
    row.variants = row.variants.filter((v) => {
      if (v.barcode && barcodeCounts.get(v.barcode.padStart(14, "0")) !== 1) v.barcode = "";
      if (!duplicateProducts.has(productId(row.key.slice(2))) &&
          (v.key === "v_undefined" || !duplicates.has(identity(v.key.slice(2)))))
        return true;
      exclude();
      return false;
    });
  return rows.filter((row) => row.variants.length);
}

function answers(rows, text) {
  if (typeof text !== "string" || !text || text.length > 800000) return null;
  const available = new Set(
    rows.flatMap((r) =>
      r.variants.map((v) => (v.key === "v_undefined" ? r.key : v.key)),
    ),
  );
  for (const line of text.split("\n")) {
    const parts = line.split(",");
    if (
      parts.length !== 2 ||
      !available.delete(parts[0]) ||
      !/^\d{1,8}(?:\.\d{1,2})?$/.test(parts[1]) ||
      Number(parts[1]) <= 0
    )
      return null;
  }
  return text;
}

async function requestedRows(source, bad, report) {
  // Downloads describe current evidence, never an unapproved settings draft.
  if (!report) source.mrpPolicy = source.mrpDraft || source.mrpPolicy;
  await feed.attach(source);
  const cursor = Listing.find({ connection: source._id })
    .select(
      "externalId canonical product prepared.raw source discontinued overrides.unpublish publicationState",
    )
    .sort({ _id: 1 })
    .lean()
    .cursor({ batchSize: 100 });
  const rows = await missing(source, cursor, report);
  if (!report && !rows.length)
    throw bad("No missing MRPs with unique item IDs were found.");
  return rows;
}
const active = () => ({ expires: { $gt: new Date() }, submittedAt: null });
function admin(router, handle, bad) {
  const path = "/supplier-request/:source";
  router.get(
    path + "/missing-evidence",
    (_req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      next();
    },
    handle(async (req) => {
      const source = await Connection.findById(req.params.source).lean();
      if (!source) throw bad("Choose a connected brand.");
      if (source.currency && source.currency !== "INR")
        throw bad("Verify the brand's INR catalogue first.");
      // Older importer versions require the original ten-column schema.
      const report = { excluded: 0, incomplete: 0, barcodes: req.query?.barcodes === "1" };
      const rows = await requestedRows(source, bad, report);
      return require("../utils/partner/missingEvidence").packet(source, rows, report);
    }),
  );
  router.get(
    path + "/template",
    handle(async (req) => {
      const source = await Connection.findById(req.params.source).lean();
      if (!source) throw bad("Choose a connected brand.");
      return { rows: await requestedRows(source, bad) };
    }),
  );
  router.post(
    path,
    handle(async (req) => {
      const source = await Connection.findById(req.params.source).lean();
      if (!source) throw bad("Choose a connected brand.");
      const eligible = {
        _id: source._id,
        $or: [
          { expires: { $lte: new Date() }, submittedAt: null },
          { purgeAt: { $lte: new Date() } },
        ],
      };
      const existing = await Request.exists({
        _id: source._id,
        $nor: [eligible],
      });
      if (existing)
        throw bad("Refresh the request and close it before creating another.");
      const rows = await requestedRows(source, bad);
      const count = rows.reduce((total, r) => total + r.variants.length, 0);
      if (Buffer.byteLength(JSON.stringify(rows)) > 11000000 || count > 25000)
        throw bad(
          "Use a connected supplier feed for a catalogue of this size.",
        );
      const token = randomBytes(32).toString("hex");
      const issuedAt = new Date(),
        expires = new Date(+issuedAt + 7 * day);
      const requestId = randomUUID();
      await Request.findOneAndReplace(
        eligible,
        {
          _id: source._id,
          actor: req.user._id,
          supplier: source.supplier,
          requestId,
          digest: hash(token),
          brand: clean(source.brand || source.name),
          rows,
          count,
          issuedAt,
          expires,
          purgeAt: new Date(+issuedAt + 30 * day),
        },
        { upsert: true, runValidators: true },
      );
      await Audit.create({
        actor: req.user._id,
        connection: source._id,
        type: "supplier-request",
        message: "Created a private MRP request for " + count + " options.",
      });
      return { token, requestId, expires, count, issuedAt };
    }),
  );
  router.get(
    path,
    handle(async (req) => {
      const source = await Connection.findById(req.params.source)
        .select("supplier")
        .lean();
      if (!source) throw bad("Choose a connected brand.");
      const record = await Request.findOne({
        _id: req.params.source,
        purgeAt: { $gt: new Date() },
        $or: [active(), { submittedAt: { $ne: null } }],
      })
        .select(req.query.reply === "1" ? "" : "-answers -rows -attestedBy")
        .lean();
      if (!record) return { request: null };
      if (String(record.supplier) !== String(source.supplier))
        return {
          request: {
            requestId: record.requestId,
            submittedAt: record.submittedAt,
            changed: true,
          },
        };
      const {
        requestId,
        issuedAt,
        expires,
        count,
        submittedAt,
        answers,
        attestedBy,
      } = record;
      return {
        request: {
          requestId,
          issuedAt,
          expires,
          count,
          submittedAt,
          answers,
          attestedBy,
          ...(submittedAt ? { rows: record.rows } : {}),
        },
      };
    }),
  );
  router.delete(
    path,
    handle(async (req) => {
      if (typeof req.body?.requestId !== "string")
        throw bad("Refresh this request.");
      const record = await Request.findOneAndDelete({
        _id: req.params.source,
        requestId: req.body.requestId,
        ...(req.body.closeReply === true
          ? { submittedAt: { $ne: null } }
          : { submittedAt: null }),
      }).select("_id");
      if (!record)
        throw bad("The request changed. Refresh to check for a reply.");
      await Audit.create({
        actor: req.user._id,
        connection: record._id,
        type: "supplier-request",
        message: req.body.closeReply
          ? "Closed supplier price reply."
          : "Revoked supplier price link.",
      });
      return { closed: true };
    }),
  );
}

function supplier() {
  const router = express.Router();
  const attempts = new Map();
  router.post(["/open", "/submit"], async (req, res) => {
    res.set("Cache-Control", "no-store");
    const unavailable = () =>
      res.status(410).json({
        message:
          "This link is invalid, expired or already used. Please request a new link from GymDrobe.",
      });
    const now = Date.now();
    if (attempts.size >= 4096) {
      for (const [key, slot] of attempts)
        if (slot.until <= now) attempts.delete(key);
    }
    const key = req.ip;
    let slot = attempts.get(key);
    if (!slot || slot.until <= now) {
      if (attempts.size >= 4096) return res.sendStatus(429);
      attempts.set(key, (slot = { count: 0, until: now + 60000 }));
    }
    if (++slot.count > 90)
      return res.status(429).json({ message: "Please retry in a minute." });
    const token = req.body?.token;
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
      return unavailable();
    try {
      const digest = hash(token);
      const record = await Request.findOne({ digest, ...active() }).lean();
      if (
        !record ||
        !(await Connection.exists({
          _id: record._id,
          supplier: record.supplier,
        }))
      )
        return unavailable();
      if (req.path === "/open")
        return res.json({
          brand: record.brand,
          rows: record.rows,
          expires: record.expires,
        });
      const who = clean(req.body.name);
      const values = answers(record.rows, req.body.mrps);
      if (!values || who.length < 2 || req.body.confirm !== true)
        return res.status(400).json({
          message:
            "Provide your name, confirm the source and enter positive INR MRPs only for the requested options.",
        });
      // Atomic consumption. Replies are private proposals, never live prices.
      const result = await Request.updateOne(
        { digest, ...active() },
        { $set: { submittedAt: new Date(), answers: values, attestedBy: who } },
      );
      if (result.modifiedCount !== 1) return unavailable();
      return res.json({ received: true });
    } catch {
      return res.status(503).json({ message: "Please try again shortly." });
    }
  });
  return router;
}
module.exports = { admin, supplier, answers, missing };
