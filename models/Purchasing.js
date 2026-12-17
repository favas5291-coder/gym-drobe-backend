"use strict";
const mongoose = require("mongoose");
const { Schema } = mongoose;
const id = Schema.Types.ObjectId;
const opts = { timestamps: true, strict: "throw", optimisticConcurrency: true };
const limits = {
  perOrderPaise: Number,
  dailyPaise: Number,
  minContributionPaise: Number,
  maxShippingPaise: Number,
  expensesPaise: Number,
};
const policy = new Schema(
  {
    _id: id,
    connection: id,
    enabled: { type: Boolean, default: false },
    approvedAt: Date,
    approvedBy: id,
    adapterKey: String,
    testedAt: Date,
    testedBy: id,
    ...limits,
    generation: Number,
    preference: { type: String, enum: ["automatic", "wait", "manual"] },
    waitMinutes: Number,
    resumedAt: Date,
    fence: Number,
  },
  opts,
);
const control = new Schema(
  {
    _id: String,
    paused: { type: Boolean, default: false },
    automation: { type: Boolean, default: true },
    catalogue: { type: Boolean, default: true },
    drafts: { type: Boolean, default: true },
    outreach: { type: Boolean, default: true },
    revision: { type: Number, default: 0 },
    changedBy: id,
    changedAt: Date,
    outreachAfter: Date,
    checkpoint: Number,
    changes: [{ _id: false, actor: id, at: Date, field: String, enabled: Boolean }],
    resumedAt: Date,
    lastCheck: Date,
    fence: Number,
  },
  opts,
);
const budget = new Schema(
  {
    _id: String,
    spent: { type: Number, default: 0 },
  },
  opts,
);
// The private queue shares identity with ManualLine. Never store a second
// customer address, supplier credential or quote token in this ledger.
const attempt = new Schema(
  {
    _id: id,
    line: id,
    order: id,
    index: Number,
    connection: id,
    orderNumber: String,
    brand: String,
    reference: { type: String, required: true, unique: true },
    claimVersion: Number,
    adapterKey: String,
    status: {
      type: String,
      enum: [
        "checking",
        "stopping",
        "released",
        "submitted",
        "uncertain",
        "review",
        "purchased",
        "manual",
      ],
    },
    reason: String,
    due: Date,
    trackingDue: Date,
    trackingCheckedAt: Date,
    trackingFailures: Number,
    item: {
      productId: String,
      variantId: String,
      sku: String,
      size: String,
      color: String,
      quantity: Number,
    },
    purchasePaise: Number,
    shippingPaise: Number,
    expensesPaise: Number,
    totalPaise: Number,
    supplierOrderNumber: String,
    purchasedAt: Date,
    submittedAt: Date,
    paymentStatus: String,
    expectedDeliveryDate: String,
    history: [{ _id: false, status: String, at: Date }],
  },
  opts,
);
attempt.index({ order: 1, index: 1 }, { unique: true });
attempt.index({ status: 1, due: 1 });
attempt.index({ connection: 1, status: 1 });
attempt.index({ trackingDue: 1 }, { sparse: true });
attempt.index(
  { connection: 1, supplierOrderNumber: 1 },
  {
    unique: true,
    partialFilterExpression: { supplierOrderNumber: { $type: "string" } },
  },
);
const audit = new Schema(
  {
    actor: id,
    connection: id,
    event: String,
    at: Date,
    ...limits,
  },
  opts,
);
const model = (name, schema) =>
  mongoose.models[name] || mongoose.model(name, schema);
module.exports = {
  Policy: model("PurchasePolicy", policy),
  Control: model("PurchaseControl", control),
  Audit: model("PurchaseAudit", audit),
  Budget: model("PurchaseBudget", budget),
  Attempt: model("PurchaseAttempt", attempt),
};
