"use strict";

const { model, Schema } = require("mongoose");

const options = { versionKey: false, strict: "throw" };
const at = { type: Date, required: true, expires: 7 * 86400 };

// Committed minute checkpoints. A single replica owns the observation for
// each UTC minute. Read-only checks are never replayed to fill missing gaps.
const sweep = new Schema({
  _id: Number, at, token: String, until: Date, completedAt: Date,
  checks: [{
    _id: false, name: String, checkedAt: Date, ms: Number,
    status: String, failures: Number, timedOut: Boolean,
  }],
}, options);

// Aggregate distributions only. No per-visitor events, identifiers, user
// agents, free-form route strings or serialized request bodies.
const samples = new Schema({
  at, release: String, histograms: {type: Schema.Types.Mixed, required: true},
}, options);

module.exports = {
  Sweep: model("PerformanceSweep", sweep),
  Samples: model("PerformanceSamples", samples),
};
