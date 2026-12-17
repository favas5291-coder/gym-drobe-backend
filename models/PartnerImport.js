const mongoose = require("mongoose");
const { Schema } = mongoose;
const id = Schema.Types.ObjectId;
const mixed = Schema.Types.Mixed;
const options = { timestamps: true, optimisticConcurrency: true };
const connection = new Schema(
  {
    origin: { type: String, required: true },
    supplier: { type: id, ref: "Supplier", required: true },
    reservationUrl: String,
    configuredBy: id,
    name: String,
    feed: String,
    discoveredFeed: Boolean,
    catalogueCheck: mixed,
    lastReadable: mixed,
    connectionTestUntil: Date,
    recoveryVersion: Number,
    platform: String,
    brand: String,
    currency: String,
    // Missing mode identifies an existing percentage connection.
    autoOffers: Boolean, offerCollection: Boolean, minBadge: {type:Number,min:0,max:100},
    priceMode: {
      type: String,
      enum: ["smart99", "exact99", "fixed", "percentage", "manual"],
    },
    fixedAmount: Number,
    previousPricing: mixed,
    pricingBasis: {
      type: String,
      enum: ["retail", "supplierCost"],
      default: "retail",
    },
    lastStockSync: Date,
    lastPriceSync: Date,
    markup: { type: Number, default: 10 },
    rounding: { type: String, enum: ["paise", "rupee"], default: "paise" },
    mrpRequired: { type: Boolean, default: true },
    logoCandidate: mixed,
    logoCheckedAt: Date,
    repairEnabled: Boolean,
    statusSales: Boolean,
    mrpPolicy: mixed,
    mrpDraft: mixed,
    verifiedMrps: {type:Map,of:Number},
    // Content rights are independent of fulfilment and price evidence.
    awaitingPublication: Boolean,
    cataloguePermission: {
      showPending: Boolean,
      approvedBy: id,
      approvedAt: Date,
      supplier: id,
      origin: String,
    },
    dispatchConfirmed: Boolean,
    defaultCategory: String,
    categoryMap: { type: Map, of: String },
    autoPublish: Boolean,
    releaseWhenReady: Boolean,
    ceilingProfit: {type:Number,min:0},
    syncStock: { type: Boolean, default: true },
    syncPrice: { type: Boolean, default: true },
    importNew: { type: Boolean, default: true },
    paused: Boolean,
    interval: { type: Number, default: 1440 },
    scheduleVersion: Number,
    credential: { type: String, select: false },
    webhookKey: { type: String, select: false },
    pendingSync: Boolean,
    feedEtag: String,
    lastPartial: Date,
    lastSuccess: Date,
    nextRun: Date,
    lastError: String,
    failures: { type: Number, default: 0 },
    configurationRevision: { type: Number, default: 0 },
    // At most one private verification may wait behind an import per source.
    verificationRequest: { after: id, revision: Number, actor: id },
    lastGoodVerification: { at: Date, products: Number, variants: Number, verified: Number, missing: Number },
  },
  options,
);
connection.index({ "verificationRequest.after": 1 }, { sparse: true });
connection.index({ origin: 1, supplier: 1 }, { unique: true });
connection.index({ paused: 1, nextRun: 1 });
// A job resumed across a deployment must not report an incomplete set of
// counters. Only a new job starts with a measured zero.
function newCounter() { return this.isNew ? 0 : undefined; }
const job = new Schema(
  {
    connection: { type: id, required: true },
    active: Boolean,
    status: String,
    mode: String,
    visited: { type: [String], select: false },
    cursor: String,
    difference: mixed,
    discoveryMethod: String,
    discoverySkipped: Number,
    discoveryReasons: mixed,
    staged: mixed,
    observedAt: Date,
    observedRevision: Number,
    recoveredBy: id,
    verifyScope: { type: String, enum: ["catalogue", "failed"] },
    issue: String,
    stage: String,
    previewConnection: mixed,
    schemaSample: mixed,
    pricingFailure: String,
    methodA: { type: Number, default: newCounter },
    methodB: { type: Number, default: newCounter },
    duplicates: { type: Number, default: newCounter },
    recovered: { type: Number, default: newCounter },
    previews: { type:Number, default:0 },
    remaining:Boolean,
    activeOnly:Boolean,
    catalogue: mixed,
    attempts: {type:Number, default:0},
    outOfScope: {type:Number, default:0},
    existingOnly:Boolean,
    scope: {type:[id], select:false},
    repaired:{ type: Number, default: 0 },
    activatedVariants: { type: Number, default: 0 },
    activatedProducts: { type: Number, default: newCounter },
    scanStartedAt: Date,
    scanFinishedAt: Date,
    inspectedProducts: { type: Number, default: newCounter },
    inspectedVariants: { type: Number, default: newCounter },
    inspectionErrors: { type: Number, default: newCounter },
    notModified: Boolean,
    mrpVerified: {type:Number, default:0},
    mrpMissing: {type:Number,default:0},
    offset: { type: Number, default: 0 },
    page: { type: Number, default: 0 },
    sourceEtag: String,
    expected: Number,
    review: { type: Number, default: 0 },
    discovered: { type: Number, default: 0 },
    imported: { type: Number, default: 0 },
    updated: { type: Number, default: 0 },
    published: { type: Number, default: 0 },
    skipped: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    lease: String,
    leaseUntil: Date,
    due: Date,
    issues: [String],
    scanError: String,
    createdBy: id,
  },
  options,
);
job.index(
  { connection: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
job.index({ active: 1, status: 1, due: 1, leaseUntil: 1 });
job.index({ connection: 1, _id: -1 });
job.index({ scanFinishedAt: 1 }, { sparse: true });
const listing = new Schema(
  {
    connection: { type: id, required: true },
    externalId: { type: String, required: true },
    canonical: String,
    product: { type: id, ref: "Product" },
    source: mixed,
    unitProfitPaise: Number,
    pricingDetails: [mixed],
    applied: mixed,
    overrides: mixed,
    identityKeys: [String],
    lastSeen: id,
    importMethod: { type: String, enum: ["bulk", "page"] },
    publicationHold: Boolean,
    reversedAt: Date,
    mrpMissing: Boolean,
    publicationState: {type:String,enum:["approval","approved","protected","excluded","blocked","published"]},
    prepared: mixed,
    lastVerified: Date,
    linkedPageRetryAt: Date,
    baseline: mixed,
    inventory: mixed,
    verificationError: String,
    mediaHealth: mixed,
    problem: String,
    discontinued: Boolean,
  },
  options,
);
// Keep progress polling proportional to changes since the last read.
listing.index({ updatedAt: 1 });
listing.index({ connection: 1, externalId: 1 }, { unique: true });
listing.index(
  { connection: 1, canonical: 1 },
  { unique: true, partialFilterExpression: { canonical: { $type: "string" } } },
);
listing.index(
  { connection: 1, identityKeys: 1 },
  {
    unique: true,
    partialFilterExpression: { "identityKeys.0": { $exists: true } },
  },
);
listing.index({ publicationState:1,"mediaHealth.due":1 });
listing.index({ "inventory.state": 1, _id: 1 });
listing.index({ "inventory.restockedAt": -1 });
listing.index({ product: 1 }, { unique: true, sparse: true });
const audit = new Schema(
  {
    connection: id,
    job: id,
    listing: id,
    actor: id,
    type: String,
    message: String,
    before: mixed,
    after: mixed,
  },
  options,
);
audit.index({ type: 1, createdAt: -1 });
audit.index({ connection: 1, createdAt: -1 });
// Each batch references audit records from one committed worker transaction.
// Avoid retaining another copy of private product or supplier data.
const changeBatch = new Schema({
  connection: { type: id, required: true },
  job: { type: id, required: true },
  mode: String, at: Date, revision: Number,
  added: Number, changed: Number, unchanged: Number, held: Number,
  events: [id], undone: Date, actor: id,
}, options);
changeBatch.index({ connection: 1, _id: -1 });
const reservation = new Schema(
  {
    order: { type: id, required: true },
    connection: id,
    endpoint: String,
    items: [mixed],
    state: {
      type: String,
      enum: ["requested", "held", "committing", "committed", "released"],
      default: "requested",
    },
    expires: Date,
    nextCheck: Date,
    lastError: String,
  },
  options,
);
reservation.index({ order: 1, connection: 1 }, { unique: true });
reservation.index({ nextCheck: 1 });
const failure = new Schema(
  {
    identityReview: { type: mixed, select: false },
    connection: id,
    identity: String,
    message: String,
    digest: String,
    open: Boolean,
    job: id,
  },
  options,
);
failure.index({ connection: 1, identity: 1 }, { unique: true });
failure.index({ connection: 1, open: 1 });
const receipt = new Schema({
  connection: { type: id, required: true },
  digest: { type: String, required: true },
  expires: { type: Date, required: true },
});
receipt.index({ connection: 1, digest: 1 }, { unique: true });
receipt.index({ expires: 1 }, { expireAfterSeconds: 0 });
const book = new Schema({connection:{type:id,required:true}, policy:{type:String,required:true}, job:id, blocked:[String], rows:[mixed], checkedAt:Date, expires:Date},options);
book.index({connection:1,policy:1},{unique:true});
book.index({expires:1},{expireAfterSeconds:0});
module.exports = {
  Operator: mongoose.model("CatalogueOperator", new Schema({
    _id: String, heartbeat: Date, lastWork: Date, errorAt: Date, recoveredAt: Date,
  }, options)),
  MrpBook: mongoose.model("PartnerMrpBook",book),
  Digest: mongoose.model(
    "PartnerInventoryDigest",
    new Schema({ _id: String, stats: mixed, status: String }, options),
  ),
  Receipt: mongoose.model("PartnerWebhookReceipt", receipt),
  Failure: mongoose.model("PartnerImportFailure", failure),
  // Preview failures must never stop live purchases or clear an import failure.
  PreviewFailure: mongoose.model("PartnerPreviewFailure", failure.clone().add({ revision: Number })),
  Reservation: mongoose.model("PartnerReservation", reservation),
  Connection: mongoose.model("PartnerSource", connection),
  Job: mongoose.model("PartnerImportJob", job),
  Listing: mongoose.model("PartnerListing", listing),
  Audit: mongoose.model("PartnerImportEvent", audit),
  Batch: mongoose.model("PartnerChangeBatch", changeBatch),
};
