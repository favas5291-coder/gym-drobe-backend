"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const { Lease, Observation } = require("../models/Operations");
const supervisor = require("../utils/operations/supervisor");
const { start, check, health, backoff } = require("../utils/operations/watchdog");

const minute = 60000;

test("activity cannot disguise stalled work and a live lease is respected", () => {
  const now = new Date();
  const anchor = { heartbeat: now, until: new Date(+now + minute) };
  assert.deepEqual(health(null, now), {
    ageSeconds: null, heartbeatSeconds: null, stale: true, leased: false,
  });
  assert.equal(health({ ...anchor, lastWork: new Date(now - 6 * minute) }, now).stale, false);
  assert.deepEqual(health({ ...anchor, lastWork: new Date(now - 7 * minute) }, now), {
    ageSeconds: 420, heartbeatSeconds: 0, stale: true, leased: true,
  });
  assert.equal(health(anchor, anchor.until).leased, false);
});

test("watchdog failures use bounded cooldowns persisted in the lease", () => {
  const errorAt = new Date();
  let last = null;
  for (const expected of [3, 6, 12, 15, 15]) {
    const delay = backoff(last);
    assert.equal(delay, expected * minute);
    last = { errorAt, until: new Date(+errorAt + delay) };
  }
});

test("a reported success without committed supervisor progress is never a verified takeover", async (t) => {
  const now = new Date();
  t.mock.method(Lease, "findOneAndUpdate", async () => null);
  t.mock.method(Lease, "findById", () => ({
    select() { return this; },
    maxTimeMS() { return this; },
    async lean() { return null; },
  }));
  const write = t.mock.method(Lease, "updateOne", async () => ({ matchedCount: 1 }));
  const run = t.mock.method(supervisor, "tick", async () => true);
  const result = await check(now);
  assert.equal(result.result, "unverified");
  assert.equal(result.retrySeconds, 180);
  assert.equal(write.mock.calls[0].arguments[1].$set.lastWork, undefined);
  run.mock.mockImplementation(async () => { throw new Error("private case information"); });
  const failed = await check(now);
  assert.equal(failed.result, "deferred");
  assert.doesNotMatch(JSON.stringify(failed), /private/);
  run.mock.mockImplementation(async () => false);
  assert.equal((await check(now)).result, "contended");
  write.mock.mockImplementation(async () => ({ matchedCount: 0 }));
  assert.equal(await check(now), null);
});

test("the timer runs independently, records only aggregate health and stops cleanly", async (t) => {
  const timers = [];
  const logs = t.mock.method(console, "info", () => {});
  const run = t.mock.method(supervisor, "tick", async () => true);
  t.mock.method(Lease, "findOneAndUpdate", async () => null);
  t.mock.method(Lease, "findById", () => ({
    select() { return this; },
    maxTimeMS() { return this; },
    async lean() {
      return { lastWork: new Date(), heartbeat: new Date(), token: "private lease data" };
    },
  }));
  t.mock.method(Lease, "updateOne", async () => ({ matchedCount: 1 }));
  t.mock.method(global, "setTimeout", (callback, delay) => {
    const timer = { callback, delay, unref: () => timer };
    timers.push(timer);
    return timer;
  });
  const cleared = t.mock.method(global, "clearTimeout", () => {});
  const stop = start();
  assert.equal(timers[0].delay, 45000);
  timers[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(run.mock.callCount(), 0);
  assert.equal(timers[1].delay, minute);
  const [info] = logs.mock.calls;
  assert.equal(info.arguments[1].result, "healthy");
  assert.equal(info.arguments[1].ageSeconds, 0);
  assert.equal(typeof info.arguments[1].elapsedMs, "number");
  assert.doesNotMatch(JSON.stringify(info.arguments), /private|token/);
  await stop();
  assert.equal(cleared.mock.calls.at(-1).arguments[0], timers[1]);
});

// Opt in with an isolated localhost replica set. No application database
// configuration or credentials are used by this integration test.
const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("only one backup can take over, commit a new observation and survive restart", {
  skip: !port && "Set GYMDROBE_WATCHDOG_MONGO_PORT to a disposable localhost rs0 replica port.",
}, async () => {
  assert.match(port, /^\d{4,5}$/);
  assert.equal(mongoose.connection.readyState, 0);
  const db = "gymdrobe_fixture_watchdog_" + randomBytes(10).toString("hex");
  const endpoint = "mongodb://127.0.0.1:" + port + "/" + db + "?replicaSet=rs0&directConnection=true";
  const connect = () => mongoose.connect(endpoint, { serverSelectionTimeoutMS: 4000 });
  await connect();
  try {
    await Lease.create({
      _id: "supervisor",
      heartbeat: new Date(),
      until: new Date(Date.now() + 2 * minute),
      lastWork: new Date(Date.now() - 8 * minute),
      token: "fixture-primary",
    });
    assert.equal((await check()).result, "active-lease");
    assert.equal(await Observation.countDocuments(), 0);
    assert.equal((await Lease.findById("supervisor")).token, "fixture-primary");

    // Simulate supervisor expiry and an interrupted watchdog, then reconnect.
    await Lease.updateMany({}, { $set: { until: new Date(0) } });
    await mongoose.disconnect();
    await connect();
    const results = await Promise.all([check(), check(), check()]);
    assert.deepEqual(results.filter(Boolean).map(row => row.result), ["takeover-verified"]);
    assert.equal(await Observation.countDocuments(), 1);
    const record = await Observation.findOne();
    assert.equal(+(await Lease.findById("supervisor")).lastWork, +record.checkedAt);
    await mongoose.disconnect();
    await connect();
    assert.equal(await check(), null);
    await Lease.updateOne({ _id: "supervisor-watchdog" }, { $set: { until: new Date(0) } });
    assert.equal((await check()).result, "healthy");
    assert.equal(await Observation.countDocuments(), 1);
  } finally {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
