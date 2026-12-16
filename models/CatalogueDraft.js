"use strict";
const { Schema, model } = require("mongoose");
// Intentionally outside PartnerConnection, Listing and Product. There is no
// supplier agreement, inventory authority or right to sell in a draft.
const batch = new Schema({
  origin: { type: String, required: true, unique: true },
  actor: Schema.Types.ObjectId,
  entry: String, kind: String, platform: String, feed: String,
  status: String, notice: String, due: Date, lease: String, until: Date,
  generation: String, page: Number, attempts: Number, observedAt: Date,
  cursor: { type: String, select: false },
  visited: { type: [String], select: false },
  rows: { type: [Schema.Types.Mixed], select: false },
  mapping: { type: Schema.Types.Mixed },
  fileRejected: Number,
  corrections: { type: [Schema.Types.Mixed], select: false },
  skipped: Number, repeated: Number, checked: Number, added: Number,
}, { timestamps: true });
batch.index({status: 1, due: 1});
const draft = new Schema({
  batch: Schema.Types.ObjectId, url: String, externalId: String,
  facts: Schema.Types.Mixed, options: [Schema.Types.Mixed],
  method: String, source: String, observedAt: Date, generation: String,
}, {timestamps:true});
draft.index({batch:1, url:1}, {unique:true});
draft.index({batch:1, externalId:1}, {unique:true, partialFilterExpression:{externalId:{$type:"string"}}});
draft.index({batch:1, _id:1});
module.exports = { Batch:model("CatalogueDraftBatch", batch), Draft:model("CatalogueDraft",draft) };
