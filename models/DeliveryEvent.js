"use strict";

const mongoose = require("mongoose");

// The connection-scoped event digest is the unique replay fence. Never retain
// the signed envelope, supplier order reference or customer contact details.
const schema = new mongoose.Schema(
  {
    _id: String,
    bodyDigest: { type: String, required: true },
    order: { type: mongoose.Schema.Types.ObjectId, required: true },
    index: { type: Number, required: true },
    receivedAt: { type: Date, default: Date.now, index: true },
    occurredAt: { type: Date, required: true },
    status: { type: String, required: true },
  },
  { strict: "throw" },
);

module.exports =
  mongoose.models.DeliveryEvent || mongoose.model("DeliveryEvent", schema);
