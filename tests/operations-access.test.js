"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const mongoose = require("mongoose");
const { meter, summary } = require("../utils/operations/access");
const Access = mongoose.model("OperationsAccess");

function respond(monitor, statusCode, finished = true) {
  const req = new Proxy({}, {
    get() { throw new Error("The counter must never inspect a request."); },
  });
  const res = Object.assign(new EventEmitter(), { statusCode });
  let calls = 0;
  monitor.observe(req, res, () => calls++);
  assert.equal(calls, 1);
  assert.equal(res.statusCode, statusCode);
  if (finished) {
    res.emit("finish");
    res.emit("finish");
  } else res.emit("close");
  return res;
}

test("only completed requests are counted once, with anonymous minute buckets", async () => {
  let clock = 60_150;
  const writes = [];
  const monitor = meter(batch => writes.push(...batch), () => clock);
  for (const status of [200, 201, 400, 401, 403, 429, 500]) respond(monitor, status);
  const unfinished = respond(monitor, 403, false);
  clock = 120_002;
  respond(monitor, 429);
  assert.equal(writes.length, 0);
  await monitor.stop();
  unfinished.emit("finish");
  await monitor.stop();
  assert.deepEqual(writes, [
    { at: new Date(60_000), requests: 7, denied: 2, limited: 1 },
    { at: new Date(120_000), requests: 1, denied: 0, limited: 1 },
  ]);
});

test("records expire after seven days and reject unrecognised fields", () => {
  const [fields, options] = Access.schema.indexes().find(([keys]) => keys.at === 1);
  assert.deepEqual(fields, { at: 1 });
  assert.equal(options.expireAfterSeconds, 604800);
  assert.throws(() => new Access({ path: "test" }), /strict/);
  assert.deepEqual(Object.keys(Access.schema.paths).sort(), ["_id", "at", "denied", "limited", "requests"]);
});

test("failed writes cannot fail a request or disclose error contents", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const monitor = meter(async () => { throw new Error("private fixture details"); });
  respond(monitor, 401);
  await monitor.stop();
  assert.deepEqual(warnings.mock.calls[0].arguments, ["Access counters unavailable."]);
});

test("supervisor gets only counters for its range, distinct from missing coverage", async (t) => {
  const range = { $gte: new Date(60_000), $lt: new Date(180_000) };
  let result = [];
  const reader = t.mock.method(Access, "aggregate", () => ({
    option: async () => result,
  }));
  assert.equal(await summary(range), null);
  const pipeline = reader.mock.calls[0].arguments[0];
  assert.deepEqual(pipeline[0], { $match: { at: range } });
  assert.deepEqual(pipeline[1].$group, {
    _id: null, requests: { $sum: "$requests" }, denied: { $sum: "$denied" }, limited: { $sum: "$limited" },
  });
  result = [{ _id: null, requests: 32, denied: 0, limited: 2, notes: "discard" }];
  assert.deepEqual(await summary(range), { requests: 32, denied: 0, limited: 2 });
  reader.mock.mockImplementation(() => { throw new Error("offline"); });
  assert.equal(await summary(range), null);
});
