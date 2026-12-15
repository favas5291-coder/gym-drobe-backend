"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const { insert } = require("../utils/operations/founder");
const { changes, warnings, changesNote, daily, dailyNote, checkLeases } = require("../utils/operations/verificationUpdates");
const { Message } = require("../models/FounderInbox");
const { Job, Audit, Connection } = require("../models/PartnerImport");
const { Sweep } = require("../models/Performance");

const now = new Date("2026-12-15T15:30:00Z");
const since = new Date(+now - 21 * 3600000);
const slot = { key: "2026-12-15", at: now, since };
const prefs = { emailEnabled: true, grant: "opted-in", since, urgentOnly: false };
const source = { name: "unsafe@example.test", credential: "private" };
const record = { _id: { start: new Date(now - 60000), connection: "a".repeat(24) },
  gained: 5, lost: 0, enabled: 1, disabled: 0, restored: 0, paused: 0 };

test("partial MRP gains and option activations stay separate, private and replay-safe", () => {
  assert.equal(changesNote({ ...record, gained: 0, enabled: 0 }, source), null);
  const note = changesNote(record, source);
  assert.equal(note.severity, "info");
  assert.match(note.body, /gained for 5.*enabled 1/);
  assert.doesNotMatch(JSON.stringify(note), /unsafe|private/);
  const first = insert(note, prefs, now).updateOne;
  assert.equal(first.update.$setOnInsert.delivery, "inbox");
  const updated = insert(changesNote({ ...record, lost: 1 }, source), prefs, now).updateOne;
  assert.deepEqual(updated.filter, first.filter);
  assert.equal(updated.update.$set.severity, "review");
  assert.ok(!Object.hasOwn(updated.update.$set, "readBy"));
  assert.doesNotMatch(changesNote({ ...record, _id: { start: now, connection: "//unsafe" } }, source).path, /unsafe/);
});

test("daily report labels synthetic checks, measured scan speed and unavailable signals", () => {
  const memo = dailyNote(slot, now, {
    jobs: { passes: 5, inspected: 10000, variants: 12000, ms: 120000 },
    checks: { probes: 4, passed: 3 }, monitored: 1200, resolved: 0, waiting: 1,
    pulses: [{ _id: "inventory", heartbeat: now }, { _id: "pricing", heartbeat: new Date(now - 100000) }],
  });
  assert.match(memo.body, /5000.0 product checks per scan minute/);
  assert.match(memo.body, /3\/4 passed \(75.0%\)/);
  assert.match(memo.body, /Inventory worker · Recent heartbeat/);
  assert.match(memo.body, /Pricing worker · No recent signal/);
  assert.equal(insert(memo, prefs, now).updateOne.update.$setOnInsert.delivery, "inbox");
  const missing = dailyNote(slot, now, {});
  assert.match(missing.body, /Checkout probe results unavailable/);
  assert.doesNotMatch(missing.body, /NaN|undefined|0%|closures · 0/);
});

const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("brand changes, expired leases, quote deduplication and timed scans on a disposable replica", {
  skip: !port && "Set GYMDROBE_WATCHDOG_MONGO_PORT to a disposable localhost rs0 replica port.",
}, async () => {
  assert.match(port, /^\d{4,5}$/);
  const db = "gymdrobe_fixture_verification_" + randomBytes(8).toString("hex");
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + db + "?replicaSet=rs0&directConnection=true",
    { serverSelectionTimeoutMS: 3000 });
  try {
    const id = () => new mongoose.Types.ObjectId();
    const connection = id(), listing = id();
    const at = new Date(Date.now() - 120000);
    const end = new Date(+at + 120000);
    const range = { key: "test", at: end, since: new Date(+at - 180000) };
    await Promise.all([Message, Job, Audit, Sweep, Connection].map(model => model.init()));
    await Connection.collection.insertOne({ _id: connection, name: "A brand", credential: "private" });
    await Audit.collection.insertMany([
      { type: "option-coverage", createdAt: at, connection, listing, after: { evidenceGained: 5, optionsEnabled: 2 } },
      { type: "purchase-recovered", createdAt: at, connection, listing },
      { type: "imported", createdAt: at, connection, listing, after: { evidenceGained: 73 } },
    ]);
    const notes = await changes(range.since, end);
    assert.equal(notes.length, 1);
    assert.match(notes[0].body, /gained for 5.*enabled 2.*returned to sale 1/);
    assert.match(notes[0].title, /A brand/);
    const write = () => Message.bulkWrite(notes.map(n => insert(n, prefs, end)));
    await write();
    await write();
    const finished = { connection, active: false, status: "needs-review", mode: "sync", failed: 0,
      inspectionErrors: 0, inspectedProducts: 90, inspectedVariants: 1325, scanFinishedAt: at,
      scanStartedAt: new Date(+at - 60000) };
    await Job.collection.insertMany([finished, { ...finished, failed: 1 }, { ...finished, mode: "prepare" },
      { connection, active: true, status: "running", leaseUntil: at, lease: "private" },
      { connection: id(), active: true, status: "running", leaseUntil: new Date(+end + 50000) }]);
    await checkLeases(insert, end);
    await checkLeases(insert, end);
    assert.equal(await Job.countDocuments({ active: true }), 2);
    assert.equal(await Message.countDocuments(), 2);
    const messages = await Message.find().lean();
    assert.ok(messages.every(m => m.delivery === "inbox"));
    assert.doesNotMatch(JSON.stringify(messages), /private/);
    const quote = { name: "quote", checkedAt: at, status: "slow" };
    await Sweep.insertMany([
      { _id: 1, at, completedAt: at, checks: [quote] },
      { _id: 2, at: end, completedAt: end, checks: [quote] },
      { _id: 3, at: new Date(+at + 1000), completedAt: end, checks: [quote] },
    ]);
    const memo = await daily(range, end, { caseVerified: 0 });
    assert.match(memo.body, /1 timed scan · 90 product checks and 1325 variant checks/);
    assert.match(memo.body, /1\/1 passed/);
    await Audit.collection.insertMany(["connection-failure", "sync-incomplete"].map(type =>
      ({ type, connection, createdAt: at, message: "private" })));
    const failed = { name: "quote", status: "failed", failures: 1, checkedAt: at };
    await Sweep.insertMany([
      { _id: 4, at, completedAt: end, checks: [failed] },
      { _id: 5, at: end, completedAt: end, checks: [failed] },
      { _id: 6, at, completedAt: end, checks: [{ ...failed, failures: 2 }] },
    ]);
    const alerts = await warnings(range.since, end);
    assert.deepEqual(alerts.map(a => a.severity), ["urgent", "review"]);
    assert.doesNotMatch(JSON.stringify(alerts), /private/);
    assert.ok(alerts.every(a => insert(a, prefs, end).updateOne.update.$setOnInsert.delivery === "inbox"));
    await Connection.updateOne({ _id: connection }, { $set: { lastSuccess: end } });
    assert.equal((await warnings(range.since, end)).length, 1);
  } finally {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
