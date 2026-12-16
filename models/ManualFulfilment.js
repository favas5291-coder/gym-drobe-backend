"use strict";
const mongoose = require("mongoose");
const { Schema } = mongoose;

// Private operations ledger. Never persist a second copy of a customer's
// address or mutate the order/payment snapshot to reflect a sourcing action.
const lineSchema = new Schema(
  {
    order: { type: Schema.Types.ObjectId, ref: "Order", required: true },
    index: { type: Number, required: true, min: 0 },
    version: { type: Number, default: 0 },
    status: { type: String, required: true },
    assignedTo: { type: Schema.Types.ObjectId, ref: "User" },
    handoverTo: { type: Schema.Types.ObjectId, ref: "User" },
    released: Boolean,
    purchasedAt: Date,
    supplierOrderNumber: String,
    purchasePaise: Number,
    shippingPaise: Number,
    expensesPaise: Number,
    courier: String,
    trackingNumber: String,
    trackingUrl: String,
    dispatchDate: String,
    expectedDeliveryDate: String,
    open: Boolean,
    pending: Boolean,
    alerts: [String],
    urgent: Boolean,
    history: [
      { _id: false, by: Schema.Types.ObjectId, at: Date, status: String },
    ],
  },
  { timestamps: true, strict: "throw" },
);
lineSchema.index({ order: 1, index: 1 }, { unique: true });
lineSchema.index({ open: 1, _id: -1 });
lineSchema.index({ urgent: 1, _id: -1 });
lineSchema.index({ pending: 1 });
const leaseSchema = new Schema({
  _id: String,
  token: String,
  until: Date,
  lastCheck: Date,
});
module.exports = {
  Line: mongoose.models.ManualLine || mongoose.model("ManualLine", lineSchema),
  Monitor:
    mongoose.models.ManualMonitor ||
    mongoose.model("ManualMonitor", leaseSchema),
};
