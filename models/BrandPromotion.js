"use strict";

const mongoose = require("mongoose");
const { Schema } = mongoose;

const history = new Schema({
  action: String,
  actor: { type: Schema.Types.ObjectId, required: true },
  at: { type: Date, required: true },
  version: Number,
}, { _id: false });

const campaign = new Schema({
  name: { type: String, required: true },
  brand: { type: String, required: true },
  kind: String,
  sponsored: Boolean,
  headline: String,
  description: String,
  cta: String,
  image: String,
  mobileImage: String,
  video: String,
  logo: String,
  placements: [String],
  productIds: [String],
  category: String,
  priority: Number,
  startsAt: Date,
  endsAt: Date,
  state: { type: String, enum: ["draft", "published", "paused", "ended"], default: "draft" },
  version: { type: Number, default: 1 },
  history: [history],
}, { timestamps: true, versionKey: false });
campaign.index({ state: 1, placements: 1, endsAt: 1, startsAt: 1 });
campaign.index({ updatedAt: -1 });

const control = new Schema({
  _id: String,
  layout: Schema.Types.Mixed,
  layouts: { type: [Schema.Types.Mixed], default: undefined },
  layoutRevision: { type: Number, default: 0 },
  paused: { type: Boolean, required: true },
  history: [history],
}, { timestamps: true, versionKey: false });

// A browser generates a one-use random nonce for each creative view.
// No customer, session, IP, referrer or raw event nonce is persisted.
const event = new Schema({
  _id: String,
  campaign: { type: Schema.Types.ObjectId, required: true },
  type: { type: String, enum: ["impression", "click"], required: true },
  placement: String,
  at: { type: Date, required: true },
}, { versionKey: false });
event.index({ campaign: 1, type: 1 });
event.index({ at: 1 }, { expireAfterSeconds: 90 * 86400 });

function model(name, schema) {
  return mongoose.models[name] || mongoose.model(name, schema);
}
module.exports = {
  Campaign: model("BrandCampaign", campaign),
  Control: model("BrandPromotionControl", control),
  Event: model("BrandPromotionEvent", event),
};
