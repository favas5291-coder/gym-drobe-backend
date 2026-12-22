"use strict";

const express = require("express");
const { createHash } = require("node:crypto");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const { Campaign, Control, Event } = require("../models/BrandPromotion");
const { promotionProducts } = require("../utils/promotionProducts");
const { PLACEMENTS, idPattern, check, field, draft, status, transition,
  matches, conflicts, publicCampaign } = require("../utils/brandPromotions");

const { layout, activeLayout } = require("../utils/promotionLayout");
const router = express.Router();
const settingsKey = "storefront";
const unavailable = "This promotion is no longer available.";
const conflict = "Another admin changed this campaign. Refresh before continuing.";
const live = now => ({ state: "published", startsAt: { $lte: now }, endsAt: { $gt: now } });
const paused = async () => Boolean((await Control.findById(settingsKey).lean())?.paused);
const audit = (req, action, version) => ({ action, version, actor: req.user._id, at: new Date() });
const revision = entry => ({ $each: [entry], $slice: -100 });
const data = row => ({ ...row, history: undefined, status: status(row) });

router.use("/admin", protect, adminOnly);

router.get("/admin", async (_req, res) => {
  const [rows, control] = await Promise.all([
    Campaign.find().sort({ updatedAt: -1 }).select("-history").lean(), Control.findById(settingsKey).lean(),
  ]);
  const metrics = await Event.aggregate([
    { $match: { at: { $gte: new Date(Date.now() - 90 * 86400000) } } },
    { $group: {
      _id: "$campaign",
      impressions: { $sum: { $cond: [{ $eq: ["$type", "impression"] }, 1, 0] } },
      clicks: { $sum: { $cond: [{ $eq: ["$type", "click"] }, 1, 0] } },
    } },
  ]);
  const counts = new Map(metrics.map(m => [String(m._id), { impressions: m.impressions, clicks: m.clicks }]));
  const now = new Date();
  const published = rows.filter(r => r.state === "published" && r.endsAt > now);
  res.json({
    success: true, paused: Boolean(control?.paused), measuredDays: 90,
    layout: control?.layout, layouts: control?.layouts || [], layoutRevision: control?.layoutRevision || 0,
    campaigns: rows.map(row => ({
      ...data(row), conflicts: conflicts(row, published, now),
      metrics: counts.get(String(row._id)) || { impressions: 0, clicks: 0 },
    })),
  });
});

router.patch("/admin/layout", async (req, res) => {
  const next = layout(req.body);
  const revisionNumber = req.body.revision;
  const filter = { _id: settingsKey };
  if (revisionNumber === 0) filter.$or = [{ layoutRevision: 0 }, { layoutRevision: { $exists: false } }];
  else filter.layoutRevision = revisionNumber;
  let saved;
  try {
    saved = await Control.findOneAndUpdate(filter, {
      $setOnInsert: { paused: false },
      $set: { layout: next },
      $inc: { layoutRevision: 1 },
      $push: {
        history: revision(audit(req, "layout", revisionNumber + 1)),
        layouts: { $each: [{ layout: next, revision: revisionNumber + 1, at: new Date() }], $slice: -10 },
      },
    }, { upsert: revisionNumber === 0, new: true }).lean();
  } catch (err) {
    if (err.code !== 11000) throw err;
  }
  check(saved, "Another admin changed the homepage. Refresh your layout.", 409);
  res.json({ success: true, layout: saved.layout, layoutRevision: saved.layoutRevision });
});

router.patch("/admin/settings", async (req, res) => {
  const stopped = req.body?.paused;
  check(typeof stopped === "boolean", "Choose pause or resume.");
  await Control.updateOne({ _id: settingsKey }, {
    $set: { paused: stopped },
    $push: { history: revision(audit(req, stopped ? "pause" : "resume")) },
  }, { upsert: true });
  res.json({ success: true, paused: stopped });
});

router.get("/admin/products", async (req, res) => {
  const brand = field(req.query.brand, 100, "brand");
  check(brand, "Choose a brand first.");
  const products = await promotionProducts({
    brand, limit: 100, category: field(req.query.category, 100, "category"),
    q: field(req.query.q, 100, "search"),
  });
  res.json({ success: true, products });
});

router.post("/admin", async (req, res) => {
  const row = await Campaign.create({
    ...draft(req.body), state: "draft", history: [audit(req, "create", 1)],
  });
  res.status(201).json({ success: true, campaign: data(row.toObject()) });
});

async function mutate(req, res) {
  check(idPattern.test(req.params.id), "Invalid campaign.");
  const version = req.body?.version;
  check(Number.isSafeInteger(version) && version >= 1, "Reload to get the latest version.", 409);
  const filter = { _id: req.params.id, version };
  const row = await Campaign.findOne(filter).lean();
  check(row, conflict, 409);
  const editing = req.method === "PUT";
  const action = editing ? "edit" : req.body?.action;
  check(typeof action === "string", "Choose an action.");
  let patch;
  if (editing) {
    check(row.state !== "ended", "Duplicate an ended campaign to start again.", 409);
    patch = { ...draft(req.body), state: "draft" };
  } else {
    patch = { state: transition(row, action) };
    if (patch.state === "published") {
      const products = await promotionProducts({
        brand: row.brand, productIds: row.productIds, category: row.category,
        limit: row.productIds.length || 1,
      });
      check(products.length, "No eligible products for this selection. Check stock and approval.", 409);
      const valid = new Set(products.map(p => String(p._id || p.id).toLowerCase()));
      check(row.productIds.every(id => valid.has(id)),
        "Remove unavailable products or products outside the selected brand and category.", 409);
      transition(row, action, new Date());
    }
  }
  // A delayed eligibility check cannot undo a concurrent pause or end.
  const updated = await Campaign.findOneAndUpdate(filter, {
    $set: patch, $inc: { version: 1 },
    $push: { history: revision(audit(req, action, version + 1)) },
  }, { new: true, runValidators: true }).lean();
  check(updated, conflict, 409);
  res.json({ success: true, campaign: data(updated) });
}
router.put("/admin/:id", mutate);
router.patch("/admin/:id", mutate);

async function hydrate(row, limit) {
  const products = await promotionProducts({
    brand: row.brand, productIds: row.productIds, category: row.category, limit,
  });
  if (!products.length) return null;
  return publicCampaign(row, products);
}

router.get("/", async (req, res) => {
  const placement = req.query.placement;
  check(PLACEMENTS.includes(placement), "Unknown placement.");
  const filters = {
    placement, q: field(req.query.q, 150, "search"),
    category: field(req.query.category, 100, "category"), brand: field(req.query.brand, 100, "brand"),
  };
  const control = await Control.findById(settingsKey).lean();
  const send = campaigns => res.json({ success: true, campaigns,
    layout: placement === "home" && !control?.paused ? activeLayout(control?.layout) : undefined });
  if (control?.paused) return send([]);
  const rows = await Campaign.find({ ...live(new Date()), placements: placement })
    .sort({ priority: -1, startsAt: -1, _id: 1 }).select("-history").lean();
  const candidates = rows.filter(row => matches(row, filters));
  const results = [];
  // Check two shelves at a time. An unavailable shelf yields its slot to the next match.
  const max = placement === "home" ? 3 : 1;
  for (let i = 0; i < candidates.length && results.length < max;) {
    const batch = await Promise.all(candidates.slice(i, i + Math.min(2, max - results.length)).map(row => hydrate(row, 1)));
    for (let j = 0; j < batch.length; j++) {
      if (batch[j]) results.push({ campaign: batch[j], version: candidates[i + j].version });
    }
    i += batch.length;
    if (placement === "home" && results[0]?.campaign.kind === "homepage-takeover") break;
  }
  if (!results.length || await paused()) return send([]);
  const current = await Campaign.find({
    ...live(new Date()), _id: { $in: results.map(item => item.campaign._id) },
  }).select("_id version").lean();
  const versions = new Map(current.map(row => [String(row._id), row.version]));
  const count = placement === "home" && results[0]?.campaign.kind === "homepage-takeover" ? 1 : max;
  return send(results.filter(item => versions.get(String(item.campaign._id)) === item.version)
    .slice(0, count).map(item => item.campaign));
});

router.get("/:id", async (req, res) => {
  check(idPattern.test(req.params.id) && !await paused(), unavailable, 404);
  const row = await Campaign.findOne({ _id: req.params.id, ...live(new Date()) }).lean();
  check(row, unavailable, 404);
  const campaign = await hydrate(row, 100);
  check(campaign && !await paused() && await Campaign.exists({
    _id: row._id, version: row.version, ...live(new Date()),
  }), unavailable, 404);
  res.json({ success: true, campaign });
});

// A bounded, short-lived rate limit supplements idempotency. These counts
// measure engagement and must never be used as an advertising invoice.
const buckets = new Map();
function limited(ip, now) {
  const key = createHash("sha256").update(String(ip)).digest("hex");
  let bucket = buckets.get(key);
  if (!bucket || now >= bucket.until) {
    if (buckets.size >= 5000) {
      for (const [id, item] of buckets) if (now >= item.until) buckets.delete(id);
      if (buckets.size >= 5000) return true;
    }
    bucket = { until: now + 60000, count: 0 };
    buckets.set(key, bucket);
  }
  return ++bucket.count > 120;
}

router.post("/:id/events", async (req, res) => {
  if (req.get("DNT") === "1" || req.get("Sec-GPC") === "1") return res.sendStatus(204);
  if (limited(req.ip, Date.now())) return res.sendStatus(429);
  const { type, eventId, placement } = req.body || {};
  check(idPattern.test(req.params.id) && ["impression", "click"].includes(type) &&
    typeof eventId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(eventId) &&
    PLACEMENTS.includes(placement), "Invalid promotion event.");
  const at = new Date();
  if (await paused() || !await Campaign.exists({
    _id: req.params.id, placements: placement, ...live(at),
  })) return res.sendStatus(204);
  const campaign = req.params.id.toLowerCase();
  const _id = createHash("sha256").update([campaign, type, eventId].join(":")).digest("hex");
  try {
    await Event.updateOne({ _id }, { $setOnInsert: { campaign, type, placement, at } }, { upsert: true });
  } catch (err) {
    if (err.code !== 11000) throw err;
  }
  return res.sendStatus(204);
});

router.use((error, _req, res, next) => {
  if (!error.publicReason) return next(error);
  res.status(error.status).json({ success: false, message: error.message });
});

module.exports = router;
