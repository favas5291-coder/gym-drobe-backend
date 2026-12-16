"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createLoad, snapshot } = require("../utils/operations/checkoutLoad");
const { meter } = require("../utils/operations/speedSamples");

function fixture() {
  let now = 0, memory = 0;
  const env = { PARTNER_RSS_LIMIT_MB: 100, PARTNER_SLOW_QUOTE_MS: 1000, PARTNER_DB_WAIT_MS: 75 };
  const load = createLoad({ clock: () => now, rss: () => memory * 1048576, env });
  return { ...load, advance: ms => { now += ms; }, usage: mb => { memory = mb; } };
}

test("a checkout during a stalled import protects the next page and keeps the safety lane open", async () => {
  const { beginQuote, readPage, advance, snapshot } = fixture();
  const slow = Promise.withResolvers();
  const page = readPage(() => slow.promise, true);
  assert.equal(await readPage(() => "other brand", true), "other brand");
  const finish = beginQuote();
  assert.equal(snapshot().reason, "checkout");
  assert.equal(await readPage(() => "unneeded", true), false);
  assert.equal(await readPage(() => "mandatory"), "mandatory");
  finish(200, 1100);
  finish(503, 1200);
  assert.equal(snapshot().reason, "latency");
  slow.resolve("original page saved");
  assert.equal(await page, "original page saved");
  advance(14999);
  assert.equal(await readPage(() => "unneeded", true), false);
  advance(1);
  assert.equal(snapshot().optionalLimit, 1);
  await readPage(async () => {
    assert.equal(await readPage(() => "too early", true), false);
  }, true);
  advance(15000);
  assert.equal(snapshot().optionalLimit, 2);
  beginQuote()(409, 1100);
  assert.equal(snapshot().optionalLimit, 2);
  beginQuote()(503, 9);
  assert.equal(snapshot().reason, "errors");
  assert.equal(snapshot().optionalLimit, 0);
  advance(45000);
  assert.deepEqual(snapshot(), { state: "normal", reason: null, activeReaders: 0,
    quotesInFlight: 0, optionalLimit: 3, deferred: 3 });
});

test("memory and MongoDB wait/connection pressure lower capacity and detach on shutdown", async () => {
  const { watchPool, snapshot, advance, usage } = fixture();
  const pool = Object.assign(new EventEmitter(), { options: { maxPoolSize: 5 } });
  const detach = watchPool(pool);
  const emit = (address, durationMS = 1) => pool.emit("connectionCheckedOut", { address, durationMS });
  usage(101);
  assert.equal(snapshot().reason, "memory");
  usage(50);
  advance(45000);
  for (let n = 0; n < 4; n++) {
    emit("one"); emit("two");
  }
  assert.equal(snapshot().state, "normal");
  pool.emit("connectionCheckedIn", { address: "one" });
  emit("one");
  assert.equal(snapshot().state, "normal");
  emit("one");
  assert.equal(snapshot().reason, "database");
  advance(60000);
  assert.equal(snapshot().optionalLimit, 0, "an exhausted pool stays protected even without new acquisitions");
  pool.emit("connectionPoolClosed", { address: "one" });
  advance(45000);
  emit("one");
  assert.equal(snapshot().state, "normal");
  emit("one", 76);
  assert.equal(snapshot().reason, "database");
  advance(45000);
  pool.emit("connectionCheckOutFailed");
  assert.equal(snapshot().reason, "database");
  detach();
  assert.deepEqual(pool.eventNames(), []);
});

test("a delayed draft can take an idle turn during an extended cooldown", async () => {
  const { beginQuote, readPage, advance } = fixture();
  beginQuote()(504, 100);
  assert.equal(await readPage(() => 1, "draft"), false);
  advance(61000);
  beginQuote()(504, 100);
  await readPage(async () => {
    assert.equal(await readPage(() => 1, "draft"), false);
  });
  assert.equal(await readPage(() => 1, "draft"), 1);
  assert.equal(await readPage(() => 2, "draft"), false);
});

test("payment handlers hold a reader slot without adding private payment telemetry", async () => {
  const saved = [];
  const { observe, close } = meter(row => saved.push(row));
  for (const path of ["/api/payments/razorpay/verify", "/api/payments/razorpay/order", "/api/payment-webhooks/razorpay"]) {
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    observe({ method: "POST", path }, res, () => {});
    assert.equal(snapshot().quotesInFlight, 1);
    res.emit("finish");
    res.emit("close");
    assert.equal(snapshot().quotesInFlight, 0);
  }
  await close();
  assert.deepEqual(saved, []);
});

test("separate worker pool uses only fresh, server-side checkout samples, once", async t => {
  const { Samples } = require("../models/Performance");
  const { sampleRemote, snapshot, advance } = fixture();
  const at = new Date();
  let calls = 0;
  t.mock.method(Samples, "find", ({ at: window }) => ({
    select() { return this; }, sort() { return this; }, limit() { return this; }, maxTimeMS() { return this; },
    async lean() {
      calls++;
      assert.ok(window.$gt >= +at - 90000);
      if (calls === 1) return [{ at, histograms: { api_Quote: { 1234: 1 } } }];
      assert.equal(+window.$gt, +at);
      return [];
    },
  }));
  await sampleRemote();
  assert.equal(snapshot().reason, "latency");
  advance(45000);
  await sampleRemote();
  assert.equal(snapshot().state, "normal");
});
