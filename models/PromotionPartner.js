"use strict";

const mongoose = require("mongoose");
const { Schema } = mongoose;

// One application per account and programme. No tax, bank, login or
// payment information is needed to consider a proposal.
const schema = new Schema({
  owner: { type: Schema.Types.ObjectId, required: true },
  programme: { type: String, enum: ["brand", "creator"], required: true },
  displayName: String,
  website: String,
  objective: String,
  category: String,
  productLink: String,
  budget: String,
  pricing: String,
  approvedAt: Date,
  acceptedAt: Date,
  stage: { type: String, enum: ["submitted", "revision", "approved", "rejected"], required: true },
  reply: String,
  revision: { type: Number, default: 1 },
  campaignId: Schema.Types.ObjectId,
  campaignRevision: Number,
  history: [new Schema({ actor: Schema.Types.ObjectId, action: String, at: Date }, { _id: false })],
}, { versionKey: false, timestamps: true });

schema.index({ owner: 1, programme: 1 }, { unique: true });
schema.index({ updatedAt: -1 });
schema.index({ campaignId: 1 }, { unique: true, partialFilterExpression: { campaignId: { $type: "objectId" } } });
module.exports = mongoose.models.PromotionPartner || mongoose.model("PromotionPartner", schema);
