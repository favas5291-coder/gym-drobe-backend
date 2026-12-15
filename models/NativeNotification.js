"use strict";
const mongoose = require("mongoose");
const { Schema } = mongoose;
const objectId = { type: Schema.Types.ObjectId, required: true, index: true };
const device = new Schema({
  _id: String, user: objectId, binding: { type: String, required: true },
  tokenHash: { type: String, required: true, unique: true },
  tokenCipher: { type: String, required: true, select: false },
  authVersion: { type: Number, required: true, min: 0 },
  platform: { type: String, enum: ["ios", "android"], required: true },
  environment: { type: String, enum: ["sandbox", "production"], required: true },
  enabled: { type: Boolean, default: false }, consentAt: { type: Date, required: true }, bindingIssuedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });
device.index({ user: 1, enabled: 1 });
device.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const delivery = new Schema({
  _id: String, user: objectId, order: objectId, device: { type: String, required: true },
  binding: { type: String, required: true }, kind: { type: String, required: true },
  sourceAt: { type: Date, required: true },
  state: { type: String, enum: ["pending", "leased", "sending", "sent", "failed", "uncertain", "cancelled"], default: "pending" },
  attempts: { type: Number, default: 0, min: 0, max: 5 },
  nextAttemptAt: { type: Date, required: true }, leaseUntil: Date, claim: String,
  code: { type: String, default: "", maxlength: 60 },
  history: { type: [{ _id: false, at: Date, state: String, code: String, actor: String }], default: [] },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });
delivery.index({ state: 1, nextAttemptAt: 1 });
delivery.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
delivery.index({ state: 1, leaseUntil: 1 });
delivery.index({ user: 1, device: 1, binding: 1 });

// Serialize device limits across replicas without modifying the user's profile.
const guard = new Schema({ _id: Schema.Types.ObjectId, revision: Number, touchedAt: Date });
guard.index({ touchedAt: 1 }, { expireAfterSeconds: 86400 });
module.exports = {
  Device: mongoose.models.NativeDevice || mongoose.model("NativeDevice", device),
  Delivery: mongoose.models.NativeDelivery || mongoose.model("NativeDelivery", delivery),
  Guard: mongoose.models.NativeBindingGuard || mongoose.model("NativeBindingGuard", guard),
};
