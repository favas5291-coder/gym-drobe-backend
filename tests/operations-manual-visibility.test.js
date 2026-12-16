"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { randomBytes } = require("node:crypto");
const { snapshot, note } = require("../utils/operations/manualVisibility");
const { dailyNote } = require("../utils/operations/verificationUpdates");
const { insert } = require("../utils/operations/founder");
const { Lease } = require("../models/Operations");
const Product = require("../models/Product");

const now = new Date();
const previous = { at: new Date(+now - 60000), active: 9, activeWithStock: 9, archived: 0 };
const current = { at: now, active: 2, activeWithStock: 2, archived: 7 };

test("manual changes go to the internal inbox once, with no claims of checkout eligibility", () => {
  assert.equal(note(null, current), undefined);
  assert.equal(note(current, previous), undefined);
  assert.equal(note(previous, { ...previous, at: now, recentlyEditedArchives: 0 }), undefined);
  assert.equal(note(previous, { ...current, active: undefined }), undefined);
  const change = note(previous, current);
  assert.equal(change.severity, "review");
  assert.match(change.body, /9 → 2/);
  const prefs = { emailEnabled: true, since: previous.at, grant: "test" };
  const op = at => insert(note(previous, { ...current, at }), prefs, at).updateOne;
  assert.equal(op(now).update.$setOnInsert.delivery, "inbox");
  assert.deepEqual(op(now).filter, op(new Date(+now + 5000)).filter);
  assert.equal(note(current, { ...previous, at: new Date(+now + 10) }).severity, "info");
  assert.equal(note(previous, { ...previous, at: now, activeWithStock: 8 }).severity, "review");
  assert.match(dailyNote({key:"today", at: now}, now, {manual:current}).body,
    /Separate manual listings · Active 2 .*Marked archived 7/);
});

const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("manual stock and archive checks are read-only and exclude imports and seller records", {
  skip: !port && "Set GYMDROBE_WATCHDOG_MONGO_PORT to a disposable localhost rs0 replica port.",
}, async () => {
  assert.match(port, /^\d{4,5}$/);
  const db = "gymdrobe_fixture_manual_" + randomBytes(8).toString("hex");
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + db + "?replicaSet=rs0&directConnection=true",
    { serverSelectionTimeoutMS: 3000 });
  try {
    await Promise.all([Product.init(), Lease.init()]);
    const empty = await snapshot(now);
    assert.equal(empty.records, 0);
    const id = new mongoose.Types.ObjectId();
    const items = [
      {stock: 4}, {stock: 0}, {isActive: false},
      {isActive: false, partnerArchived: true, updatedAt: now},
      {isActive: false, partnerArchived: true, updatedAt: new Date(+now - 3600001)},
      {partnerListing: id}, {catalogueOnly:true}, {marketplaceListing:id}, {marketplaceAccount:id},
    ].map((o,i) => ({isActive: true, name: "Private"+i, sku: "private-"+i, slug: "manual"+i, productCode:"manual-"+i,...o}));
    await Product.collection.insertMany(items);
    const before = await Product.collection.find().toArray();
    const seen = await snapshot(now);
    assert.deepEqual(seen, { at: now, records: 5, active: 2, activeWithStock: 1, archived: 2, recentlyEditedArchives: 1 });
    await Lease.updateOne({_id:"fixture"},{$set:{manual:seen}},{upsert:true});
    assert.deepEqual((await Lease.findById("fixture").lean()).manual, seen);
    assert.deepEqual(await Product.collection.find().toArray(), before);
  } finally {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
