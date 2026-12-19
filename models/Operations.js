"use strict";

const mongoose = require("mongoose");
const { Schema } = mongoose;

// Append-only observations of the source order and its purchase references.
// A revision is a snapshot, never an additional sale or settlement.
const revision = new Schema(
  {
    _id: String,
    order: { type: Schema.Types.ObjectId, required: true, immutable: true },
    observedAt: { type: Date, required: true, immutable: true },
    entry: { type: Schema.Types.Mixed, required: true, immutable: true },
    refs: { type: Schema.Types.Mixed, required: true, immutable: true },
  },
  { versionKey: false, strict: "throw" },
);
revision.index({ order: 1, observedAt: -1 });

const daily = new Schema(
  {
    _id: String,
    recordedAt: Date,
    until: Date,
    topBrand: Schema.Types.Mixed,
    topProduct: Schema.Types.Mixed,
    lossBrand: Schema.Types.Mixed,
    lossSupplier: Schema.Types.Mixed,
    lossProduct: Schema.Types.Mixed,
    priorities: { type: [String], default: undefined },
    counts: Schema.Types.Mixed,
    finance: Schema.Types.Mixed,
  },
  { versionKey: false, strict: "throw" },
);

const lease = new Schema(
  {
    _id: String,
    until: Date,
    token: String,
    heartbeat: Date,
    lastWork: Date,
    errorAt: Date,
    watermark: Date,
    manual: { type: new Schema({
      at: Date, records: Number, active: Number, activeWithStock: Number,
      archived: Number, recentlyEditedArchives: Number,
    }, { _id: false, strict: "throw" }), default: undefined },
    lastDay: String,
  },
  { versionKey: false, strict: "throw" },
);

// One small, anonymous observation per successful pass. Daily summaries
// survive expiry of the raw observations.
const observation = new Schema(
  {
    checkedAt: { type: Date, required: true, expires: 35 * 86400 },
    elapsedMs: { type: Number, required: true },
    issues: [{
      _id: false,
      code: String,
      count: Number,
      since: Date,
    }],
    cleared: [String],
    requeued: Number,
    restricted: Number,
    withStock: Number,
    soldOut: Number,
    unknown: Number,
    missingMRP: Number,
  },
  { versionKey: false, strict: "throw" },
);

// One admin-only snapshot. Only counts, known causes, display names and
// connection identifiers are included. Earlier history stays anonymous.
const recovery = new Schema(
  {
    _id: String,
    checkedAt: Date,
    totals: Schema.Types.Mixed,
    brandCount: Number,
    brands: [Schema.Types.Mixed],
  },
  { versionKey: false, strict: "throw" },
);

const traffic = new Schema(
  {
    at: { type: Date, required: true, expires: 35 * 86400 },
    requests: Number,
    elapsedMs: Number,
    publicBodies: Number,
    plainBytes: Number,
    responseBytes: Number,
    slow: Number,
    serverErrors: Number,
  },
  { versionKey: false, strict: "throw" },
);

// Only the latest confirmed breakdown applies. Earlier receipts remain auditable.
const charge = {
  type: Number,
  min: 0,
  max: 1e10,
  required: true,
  validate: Number.isSafeInteger,
};
const receipt = new Schema(
  {
    order: { type: Schema.Types.ObjectId, required: true },
    by: { type: Schema.Types.ObjectId, required: true },
    at: { type: Date, required: true },
    sequence: { type: Number, required: true, min: 1 },
    reference: { type: String, required: true, unique: true },
    source: { type: String, required: true },
    gatewayPaise: charge,
    taxPaise: charge,
    returnShippingPaise: charge,
    otherPaise: charge,
    reimbursementPaise: charge,
  },
  { versionKey: false, strict: "throw" },
);
receipt.index({ order: 1, sequence: -1 }, { unique: true });
receipt.index({ at: 1 });

const alert = new Schema(
  {
    _id: String,
    token: String,
    until: Date,
    active: [String],
    lastAttempt: Date,
    lastSent: Date,
    lastError: Date,
  },
  { versionKey: false, strict: "throw" },
);

module.exports = {
  Recovery: mongoose.model("OperationsRecovery", recovery),
  Traffic: mongoose.model("OperationsTraffic", traffic),
  Observation: mongoose.model("OperationsObservation", observation),
  Alert: mongoose.model("OperationsAlert", alert),
  Receipt: mongoose.model("OperationsReceipt", receipt),
  Revision: mongoose.model("OperationsRevision", revision),
  Daily: mongoose.model("OperationsDaily", daily),
  // A 21:00 briefing must never overwrite a final midnight statement.
  Briefing: mongoose.model("OperationsBriefing", daily.clone()),
  Lease: mongoose.model("OperationsLease", lease),
};
