"use strict";

const mongoose = require("mongoose");
const { Schema } = mongoose;
const task = new Schema({
  _id: String, role: String, code: String, reason: String, action: String, tool: String,
  owner: String, state: String, escalated: Boolean, signature: String,
  brand: String, connection: String, impact: Number,
  openedAt: Date, lastSeen: Date, updatedAt: Date, observedAt: Date, dueAt: Date, verifiedAt: Date,
  lastAttempt: Date, nextTry: Date, retries: Number, checks: Number, attempts: Number, reopens: Number,
  // Private membership lets QA verify the same listings after a repair.
  listings: [String], pending: [String],
}, { versionKey: false, strict: "throw" });
task.index({ state: 1, dueAt: 1 });
const event = new Schema({
  caseId: String, at: Date, role: String, owner: String, state: String,
  impact: Number, opened: Boolean, reopened: Boolean, escalated: Boolean, verified: Boolean,
}, { versionKey: false, strict: "throw" });
event.index({ at: -1 });
event.index({ caseId: 1, at: -1 });
module.exports = {
  Task: mongoose.model("DepartmentCase", task),
  Event: mongoose.model("DepartmentCaseEvent", event),
};
