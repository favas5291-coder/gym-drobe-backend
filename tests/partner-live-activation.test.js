"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { Connection, Listing, Job, Audit } = require("../models/PartnerImport");
const Supplier = require("../models/Supplier");
const { restriction, inScope } = require("../utils/partner/activation");

const id = () => new mongoose.Types.ObjectId();
function approved() {
  const supplier = id(), origin = "https://example.test";
  return {
    _id: id(), supplier, origin, platform: "shopify", configurationRevision: 8,
    autoPublish: true, releaseWhenReady: true, repairEnabled: true,
    syncStock: true, syncPrice: true, mrpRequired: true,
    cataloguePermission: { showPending: true, approvedAt: new Date(), supplier, origin },
    mrpPolicy: { mode: "auto" },
    mrpDraft: { mode: "feed", check: "complete", until: 1 },
  };
}

test("activation accepts only the saved, current release policy", () => {
  const source = approved();
  assert.equal(restriction(source, 8), undefined);
  assert.match(restriction(source, 7), /refresh/i);
  for (const patch of [
    { paused: true }, { awaitingPublication: true }, { repairEnabled: false },
    { autoPublish: false }, { releaseWhenReady: false }, { syncStock: false },
    { syncPrice: false }, { cataloguePermission: {} }, { supplier: id() },
    { origin: "https://other.example.test" },
    { mrpPolicy: { mode: "feed", until: 1 }, mrpDraft: { mode: "auto" } },
  ]) assert.ok(restriction({ ...source, ...patch }, 8), JSON.stringify(patch));
});

test("only matching public products and previews can enter activation", () => {
  const source = approved();
  const canonical = source.origin + "/products/shirt";
  const row = {
    _id: id(), product: id(), externalId: "19", canonical,
    publicationState: "blocked", applied: { fields: {} },
  };
  const entry = { id: "19", canonical, listing: row };
  const preview = {
    _id: row.product, partnerListing: row._id, supplier: source.supplier,
    isActive: false, catalogueOnly: true, previewStatus: { pending: "price" },
    meeshoProductLink: canonical,
  };
  assert.equal(inScope(source, entry, preview), true);
  assert.equal(inScope(source, { ...entry, listing: { ...row, publicationState: "published" } },
    { ...preview, isActive: true, catalogueOnly: false }), true);
  assert.equal(inScope(source, { ...entry, listing: undefined }, preview), false);
  assert.equal(inScope(source, entry, null), false);
  assert.equal(inScope(source, { ...entry, id: "20" }, preview), false);
  for (const patch of [
    { overrides: { unpublish: true } }, { overrides: { price: 699 } },
    { publicationHold: true }, { discontinued: true }, { applied: undefined },
    { mediaHealth: { broken: true } }, { canonical: canonical + "-2" },
    ...["approval", "approved", "protected", "excluded"].map(publicationState => ({ publicationState })),
  ]) assert.equal(inScope(source, { ...entry, listing: { ...row, ...patch } }, preview), false);
  for (const patch of [
    { supplier: id() }, { partnerListing: id() }, { _id: id() },
    { partnerArchived: true }, { catalogueOnly: false }, { previewStatus: undefined },
    { meeshoProductLink: canonical + "-2" },
  ]) assert.equal(inScope(source, entry, { ...preview, ...patch }), false);
  source.cataloguePermission.showPending = false;
  assert.equal(inScope(source, entry, preview), false);
});

test("admin action schedules once, joins equivalent work and never promotes a draft", async t => {
  const handlers = {};
  require("../routes/repairRoutes")(
    { post(path, fn) { handlers[path] = fn; } }, fn => fn, message => Error(message),
  );
  const source = approved(), saved = JSON.stringify(source);
  let job, audit;
  const query = value => ({
    select() { return this; }, lean() { return this; }, session() { return value; },
  });
  t.mock.method(mongoose.connection, "transaction", fn => fn({}));
  t.mock.method(Connection, "findById", () => query(source));
  t.mock.method(Supplier, "findById", () => ({
    select() { return this; }, session() { return this; },
    lean: () => ({
      status: "active", fulfillment: { dispatchToCustomer: true }, verification: { status: "verified" },
    }),
  }));
  t.mock.method(Listing, "exists", () => query({ _id: id() }));
  t.mock.method(Job, "findOne", () => query(job));
  const creates = t.mock.method(Job, "create", ([values]) => [job = { _id: id(), ...values }]);
  t.mock.method(Audit, "create", ([event]) => { audit = event; });
  const user = { _id: id() };
  const activate = (patch = {}) => handlers["/repair/activate"]({
    user, body: { source: String(source._id), revision: 8, ...patch },
  });
  await assert.rejects(activate({ revision: 7 }), /refresh/i);
  await assert.rejects(activate({ publishAll: true }), /saved connection/i);
  await assert.rejects(activate({ mrps: "p_19,1499" }), /saved connection/i);
  await assert.rejects(activate({ source: { $ne: null } }), /saved connection/i);
  const queued = await activate();
  assert.deepEqual(queued, { job: job._id, scheduled: true, joined: false });
  assert.equal(job.mode, "activate");
  assert.equal(job.observedRevision, 8);
  assert.equal(job.activeOnly, true);
  assert.equal(job.existingOnly, undefined);
  assert.equal(audit.actor, user._id);
  assert.equal(audit.job, job._id);
  assert.deepEqual(await activate(), { ...queued, joined: true });
  job.mode = "prepare";
  await assert.rejects(activate(), /another check/i);
  assert.equal(creates.mock.callCount(), 1);
  assert.equal(JSON.stringify(source), saved);
});
