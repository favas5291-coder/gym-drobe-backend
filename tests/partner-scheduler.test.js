"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: flush } = require("node:timers/promises");

test("saved work wakes the idle consumer once, never overlaps or restarts after shutdown", async t => {
  t.mock.method(require("../utils/operations/automation"), "read", async () => ({}));
  t.mock.method(require("../utils/partner/privateCatalogue"), "tick", async () => false);
  const worker = require("../utils/partner/worker");
  const { wake } = require("../utils/partner/queueWake");
  const { Connection } = require("../models/PartnerImport");
  const { resolve, promise } = Promise.withResolvers();
  let prices = 0, reads = 0;
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(require("../utils/partner/inventory"), "migrate", async () => {});
  t.mock.method(require("../utils/partner/inventory"), "digest", async () => {});
  t.mock.method(require("../utils/partner/reservations"), "reconcile", async () => {});
  t.mock.method(require("../utils/partner/manualMonitor"), "start", () => async () => {});
  t.mock.method(require("../utils/partner/operators"), "pulse", async () => {});
  t.mock.method(Connection, "findOne", () => { throw Error("No audit database"); });
  t.mock.method(worker, "tick", async (_, role) => {
    if (role === "inventory") reads++;
    else if (++prices === 2) await promise;
    return false;
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  // Capture this test's stub just as the production runner captures tick.
  delete require.cache[require.resolve("../utils/partner/runner")];
  t.after(() => { delete require.cache[require.resolve("../utils/partner/runner")]; });
  const stop = require("../utils/partner/runner").startPartnerWorker();
  const advance = async ms => { t.mock.timers.tick(ms); await flush(); };
  await advance(0);
  await advance(1);
  assert.deepEqual([reads, prices], [1, 1]);
  wake("pricing");
  await advance(1);
  assert.equal(prices, 2);
  for (let i = 0; i < 30; i++) wake("pricing");
  wake("inventory", 1000);
  await advance(200);
  assert.deepEqual([reads, prices], [1, 2]);
  resolve();
  await flush();
  await advance(1);
  assert.equal(prices, 3);
  await advance(800);
  assert.equal(reads, 2);
  await stop();
  wake("pricing");
  await advance(10000);
  assert.deepEqual([reads, prices], [2, 3]);
});

test("slow private scans and startup reporting cannot block another brand, pricing, or reservations", async t => {
  t.mock.method(require("../utils/operations/automation"), "read", async () => ({}));
  t.mock.method(require("../utils/partner/privateCatalogue"), "tick", async () => false);
  const worker = require("../utils/partner/worker");
  const stock = require("../utils/partner/inventory");
  const reservations = require("../utils/partner/reservations");
  const manual = require("../utils/partner/manualMonitor");
  const operators = require("../utils/partner/operators");
  const { Connection } = require("../models/PartnerImport");
  let pricing = 0, inventory = 0, reconciles = 0;
  const { resolve, promise } = Promise.withResolvers();
  const method = (target, name, fn) => t.mock.method(target, name, fn);
  method(console, "info", () => {});
  method(console, "warn", () => {});
  method(stock, "migrate", async () => {});
  method(stock, "digest", async () => {});
  method(manual, "start", () => async () => {});
  method(operators, "pulse", async () => {});
  method(Connection, "findOne", () => ({
    sort() { return this; },
    select() { return this; },
    async lean() { await promise; throw Error("Report offline"); },
  }));
  method(reservations, "reconcile", async () => { reconciles++; });
  method(worker, "tick", async (_, role) => {
    if (role === "pricing") pricing++;
    else if (++inventory === 1) await promise;
    return false;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stop = require("../utils/partner/runner").startPartnerWorker();
  t.mock.timers.tick(0);
  await flush();
  t.mock.timers.tick(1);
  await flush();
  assert.equal(inventory, 1);
  t.mock.timers.tick(2100);
  await flush();
  assert.equal(inventory, 2);
  assert.equal(pricing, 2);
  assert.equal(reconciles, 2);
  const ending = stop();
  resolve();
  await ending;
  t.mock.timers.tick(600000);
  await flush();
  assert.equal(inventory, 2);
  assert.equal(pricing, 2);
  assert.equal(reconciles, 2);
});

test("cold readers share a robots policy and an origin rate limit, with recovery after errors", async () => {
  const { rules } = require("../utils/partner/crawl");
  const source = {origin: "https://cold-policy.example"};
  let hits = 0;
  const read = async () => {
    if (++hits === 1) throw Error("offline");
    return { buffer: Buffer.from("User-agent: *\nDisallow: /products/private") };
  };
  await assert.rejects(rules(source, read), /crawl permission/);
  const [first, second] = await Promise.all([rules(source, read), rules(source, read)]);
  assert.equal(hits, 2);
  assert.equal(first, second);
  assert.equal(first.policy.isAllowed(source.origin + "/products/private", "GymDrobePartnerImporter"), false);
});

test("a slow read renews only its own live lease and stops on lost ownership", async t => {
  const { Connection, Job } = require("../models/PartnerImport");
  t.mock.method(require("../utils/partner/verificationQueue"), "resume", async () => {});
  const { tick } = require("../utils/partner/worker");
  const { promise, resolve } = Promise.withResolvers();
  const job = { _id: "job", connection: "brand", lease: "active-token" };
  t.mock.method(Connection, "findOne", () => ({
    sort() { return this; }, select() { return this; }, async lean() { return null; },
  }));
  t.mock.method(Job, "findOneAndUpdate", async () => job);
  t.mock.method(Connection, "findById", () => ({ select: () => promise }));
  const writes = [];
  t.mock.method(Job, "updateOne", async (filter, update) => {
    writes.push({ filter, update });
    return { modifiedCount: writes.length === 1 ? 1 : 0 };
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const work = tick(undefined, "inventory");
  await flush();
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(20000);
    await flush();
  }
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0].filter, { _id: job._id, active: true, staged: null,
    lease: job.lease, leaseUntil: { $gt: new Date(21000) }, status: "running" });
  assert.equal(+writes[0].update.$set.leaseUntil, 81000);
  resolve({ paused: true });
  await work;
  assert.equal(writes[2].update.$set.status, "paused");
});
