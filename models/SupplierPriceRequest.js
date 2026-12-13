"use strict";
const mongoose = require("mongoose");
const { Schema } = mongoose;

// One open request per partner connection. Keep the supplier view isolated from
// the raw catalogue, including on reads after a subsequent import.
const request = new Schema({
  _id: Schema.Types.ObjectId,
  supplier: { type: Schema.Types.ObjectId, required: true },
  actor: { type: Schema.Types.ObjectId, required: true },
  requestId: { type: String, required: true },
  digest: { type: String, required: true, select: false, unique: true },
  brand: String,
  issuedAt: Date,
  expires: Date,
  purgeAt: { type: Date, required: true, expires: 0 },
  rows: [Schema.Types.Mixed],
  count: Number,
  submittedAt: Date,
  answers: String,
  attestedBy: String,
});
module.exports = mongoose.model("SupplierPriceRequest", request);
