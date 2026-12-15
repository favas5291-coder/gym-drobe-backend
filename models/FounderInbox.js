"use strict";

const mongoose = require("mongoose");
const { Schema } = mongoose;

const message = new Schema({
  recordedAt: {type: Date, index: true},
  fingerprint: { type: String, required: true, unique: true },
  at: { type: Date, required: true, expires: 90 * 86400 },
  severity: { type: String, enum: ["info", "review", "urgent", "recovered"], required: true },
  title: String, body: String, path: String,
  readBy: { type: [Schema.Types.ObjectId], default: undefined },
  delivery: { type: String, enum: ["inbox", "queued", "unconfirmed", "failed", "sent"] },
  grant: String, attempt: String, attempts: Number, retryAt: Date,
}, { strict: "throw", versionKey: false });
message.index({ delivery: 1, retryAt: 1 });

const preferences = new Schema({
  _id: Schema.Types.ObjectId, emailEnabled: Boolean, urgentOnly: Boolean,
  destinationHash: String, grant: String, since: Date,
}, { strict: "throw", versionKey: false });

module.exports = {
  Message: mongoose.model("FounderMessage", message),
  Preferences: mongoose.model("FounderPreferences", preferences),
};
