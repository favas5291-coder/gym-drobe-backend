"use strict";

const express = require("express");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const Partner = require("../models/PromotionPartner");
const { Campaign, Control, Event } = require("../models/BrandPromotion");
const { check, field, idPattern, status } = require("../utils/brandPromotions");
const { promotionProducts } = require("../utils/promotionProducts");

const router = express.Router();
const stale = "The application has changed. Refresh and check its current status.";
const modes = ["Discuss terms", "Fixed fee", "Per click", "Per 1,000 impressions", "Per sale", "Custom agreement"];
const history = (req, action) => ({ $each: [{ actor: req.user._id, action, at: new Date() }], $slice: -50 });

function checkedUrl(input, optional = false) {
  const value = field(input, 600, "public link");
  if (!value && optional) return "";
  let url;
  try { url = new URL(value); } catch { check(false, "Enter a complete public HTTPS link."); }
  check(url.protocol === "https:" && !url.username && !url.password && !url.port &&
    !url.search && !url.hash && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname),
    "Use a public HTTPS page link without credentials or tracking parameters.");
  return url.href;
}

function proposal(body) {
  check(body?.accepted === true, "Confirm your right to submit this application.");
  check(["brand", "creator"].includes(body.programme), "Select a programme.");
  const displayName = field(body.displayName, 100, "name");
  const objective = field(body.objective, 500, "objective");
  const category = field(body.category, 100, "category");
  check(displayName && objective && category && modes.includes(body.pricing),
    "Enter your name, category, proposal and preferred terms.");
  const budget = field(body.budget, 10, "budget");
  check(!budget || /^[1-9]\d{0,8}$/.test(budget), "Use a whole rupee amount.");
  return {
    programme: body.programme, displayName, objective, category, budget, pricing: body.pricing,
    website: checkedUrl(body.website), productLink: checkedUrl(body.productLink, true),
    acceptedAt: new Date(), stage: "submitted", reply: "",
  };
}

function view(row) {
  const { _id, programme, displayName, category, objective, budget, pricing, website, productLink,
    stage, reply, revision, updatedAt } = row;
  return { _id, programme, displayName, category, objective, budget, pricing, website, productLink,
    stage, reply, revision, updatedAt };
}

async function partnerSummary(row) {
  const summary = view(row);
  if (row.stage !== "approved" || !row.campaignId || !row.approvedAt) return summary;
  // Use the administrator's explicit assignment, never a brand or URL supplied by the applicant.
  const campaign = await Campaign.findOne({ _id: row.campaignId, sponsored: true }).lean();
  if (!campaign || campaign.state === "draft" || row.campaignRevision !== campaign.version) return summary;
  const since = new Date(Math.max(+row.approvedAt, Date.now() - 90 * 86400000));
  const metric = type => Event.countDocuments({ campaign: campaign._id, type, at: { $gte: since } });
  const [impressions, clicks, control] = await Promise.all([
    metric("impression"), metric("click"), Control.findById("storefront").lean(),
  ]);
  const live = status(campaign) === "active" && !control?.paused && (await promotionProducts({
    brand: campaign.brand, category: campaign.category, productIds: campaign.productIds, limit: 1,
  })).length > 0;
  summary.report = { impressions, clicks, since, liveId: live ? String(campaign._id) : null };
  return summary;
}

router.get("/partners", protect, async (req, res) => {
  const rows = await Partner.find({ owner: req.user._id }).lean();
  res.json({ success: true, applications: await Promise.all(rows.map(partnerSummary)) });
});

router.post("/partners", protect, async (req, res) => {
  const next = proposal(req.body);
  const owner = req.user._id;
  const filter = { programme: next.programme, owner };
  let row;
  if (req.body.revision != null) {
    check(Number.isSafeInteger(req.body.revision), stale, 409);
    row = await Partner.findOneAndUpdate({
      ...filter, stage: "revision", revision: req.body.revision,
    }, {
      $set: next, $inc: { revision: 1 }, $push: { history: history(req, "resubmit") },
    }, { new: true, runValidators: true }).lean();
    check(row, stale, 409);
  } else {
    row = await Partner.create({ ...next, owner, history: history(req, "submit").$each });
  }
  res.status(201).json({ success: true, application: view(row) });
});

router.get("/admin/partners", protect, adminOnly, async (_req, res) => {
  const rows = await Partner.find().sort({ updatedAt: -1 }).select("-history").lean();
  res.json({ success: true, applications: rows.map(row => ({
    ...view(row), owner: row.owner, campaignId: row.campaignId || "",
  })) });
});

router.patch("/admin/partners/:id", protect, adminOnly, async (req, res) => {
  const { stage, revision, campaignId } = req.body || {};
  check(idPattern.test(req.params.id) && Number.isSafeInteger(revision), stale, 409);
  check(["revision", "approved", "rejected"].includes(stage), "Choose a review outcome.");
  const reply = field(req.body.reply, 350, "review reply");
  check(stage === "approved" || reply, "Provide a reason the applicant can act on.");
  const existing = await Partner.findOne({ _id: req.params.id, revision }).lean();
  check(existing, stale, 409);
  check(String(existing.owner) !== String(req.user._id), "Another administrator must review this application.", 403);
  const update = { stage, reply, campaignId: null, approvedAt: null, campaignRevision: null };
  if (stage === "approved" && campaignId) {
    check(typeof campaignId === "string" && idPattern.test(campaignId), "Choose a campaign.");
    const campaign = await Campaign.findOne({ _id: campaignId, sponsored: true, state: "published" }).lean();
    check(campaign && ["active", "scheduled"].includes(status(campaign)),
      "Choose a current or scheduled sponsored campaign.");
    check(existing.programme !== "brand" ||
      campaign.brand.toLowerCase() === existing.displayName.toLowerCase(),
      "The campaign brand must match the approved brand.");
    update.campaignId = campaign._id;
    update.campaignRevision = campaign.version;
    update.approvedAt = String(existing.campaignId) === String(campaign._id) && existing.campaignRevision === campaign.version && existing.approvedAt
      ? existing.approvedAt : new Date();
  }
  const row = await Partner.findOneAndUpdate({ _id: existing._id, revision }, {
    $set: update, $inc: { revision: 1 }, $push: { history: history(req, stage) },
  }, { new: true, runValidators: true }).lean();
  check(row, stale, 409);
  res.json({ success: true, application: { ...view(row), owner: row.owner, campaignId: row.campaignId || "" } });
});

router.use((error, _req, res, next) => {
  if (error.code === 11000) return res.status(409).json({
    success: false, message: "An application or campaign assignment already exists. Refresh and check.",
  });
  if (!error.publicReason) return next(error);
  res.status(error.status).json({ success: false, message: error.message });
});

module.exports = router;
module.exports.proposal = proposal;
module.exports.view = view;
