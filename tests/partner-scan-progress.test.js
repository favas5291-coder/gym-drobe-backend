"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Job, Connection, Listing } = require("../models/PartnerImport");
const { snapshot, inspect } = require("../utils/partner/scanProgress");

const source = { lastStockSync: new Date(50000), nextRun: new Date(400000) };
const at = new Date(150000);
const current = {
  mode: "sync", active: true, status: "running", leaseUntil: new Date(210000),
  inspectedProducts: 20, inspectedVariants: 250, inspectionErrors: 0,
  scanStartedAt: new Date(120000), expected: 90,
};

test("completed catalogue inspections are independent of MRP evidence and activation", () => {
  const job = new Job({
    mode: "sync", active: false, status: "needs-review", discovered: 90,
    scanStartedAt: new Date(10000), scanFinishedAt: new Date(70000),
    review: 89, mrpMissing: 89, mrpVerified: 1, published: 0,
  });
  for (let i = 0; i < 90; i++)
    inspect(job, { variants: Array(i ? i < 18 ? 14 : 15 : 7).fill({}) }, { verified: i === 0 });
  const result = snapshot(source, job, at);
  assert.equal(result.state, "completed");
  assert.equal(result.complete, true);
  assert.equal(result.inspectedProducts, 90);
  assert.equal(result.expectedProducts, 90);
  assert.equal(result.inspectedVariants, 1325);
  assert.equal(result.activatedProducts, 0);
  assert.equal(result.activatedVariants, 0);
  assert.equal(result.lastSuccess, source.lastStockSync.toISOString());
  assert.equal(result.elapsedMs, 60000);
  assert.equal(result.productsPerMinute, 90);
  assert.equal(result.etaSeconds, null);
  assert.equal(result.nextRun, source.nextRun.toISOString());
  inspect(job, {}, undefined);
  assert.equal(job.inspectionErrors, 1);
  assert.equal(snapshot(source, job, at).complete, false);
});

test("a restarted legacy scan never invents counters, throughput or activation totals", () => {
  const job = Job.hydrate({ discovered: 35, status: "running", active: true, leaseUntil: new Date(190000) });
  inspect(job, { variants: [1, 2] }, { verified: true });
  const report = snapshot(source, job, at);
  assert.equal(report.inspectedProducts, null);
  assert.equal(report.inspectedVariants, null);
  assert.equal(report.activatedVariants, null);
  assert.equal(report.productsPerMinute, null);
  assert.equal(report.etaSeconds, null);
  assert.equal(snapshot(source, null, at).state, "idle");
});

test("queue, retry, expired lease and partial results do not report 100% completion", () => {
  const report = (patch, s = source) => snapshot(s, { ...current, ...patch }, at);
  assert.equal(report({}).productsPerMinute, 40);
  assert.equal(report({}).etaSeconds, 105);
  assert.equal(report({ expected: undefined }).etaSeconds, null);
  assert.equal(report({ activeOnly: true }).expectedProducts, null);
  assert.equal(report({ outOfScope: 10 }).expectedProducts, null);
  assert.equal(report({ status: "queued", scanStartedAt: null }).state, "queued");
  assert.equal(report({ status: "queued", due: new Date(90000) }).state, "interrupted");
  assert.equal(report({ leaseUntil: at }).state, "interrupted");
  assert.equal(report({ leaseUntil: at }).etaSeconds, null);
  assert.equal(report({ status: "partial", attempts: 1, due: new Date(200000) }).state, "retrying");
  assert.equal(report({}, { paused: true }).state, "paused");
  for (const patch of [{ status: "partial" }, { status: "needs-review", failed: 1 },
    { status: "completed", discoverySkipped: 2 }]) {
    const partial = report({ ...patch, active: false });
    assert.equal(partial.state, "partial");
    assert.equal(partial.complete, false);
    assert.equal(partial.etaSeconds, null);
  }
  assert.equal(report({ active: false, status: "needs-review", scanError: "expired" }).state, "failed");
  assert.equal(report({ active: false, status: "cancelled" }).state, "interrupted");
});

test("only a matching conditional response can refresh an unchanged feed", async () => {
  const { page } = require("../utils/partner/adapters");
  const feed = { platform: "feed", origin: "https://brand.test", feed: "https://brand.test/feed" };
  const empty = await page(feed, null, async () => ({
    type: "application/json", buffer: Buffer.from('{"products":[]}'), etag: "v1",
  }), "v1");
  assert.equal(empty.etag, null);
  assert.equal(empty.notModified, undefined);
  const unchanged = async () => ({ etag: "v1", notModified: true });
  await assert.rejects(page(feed, null, unchanged, "v2"), /conditional/);
  await assert.rejects(page(feed, null, unchanged), /conditional/);
  const cached = await page(feed, null, unchanged, "v1");
  assert.equal(cached.notModified, true);
  const result = snapshot(source, { ...cached, status: "completed", active: false }, at);
  assert.equal(result.state, "unchanged");
  assert.equal(result.complete, false);
  assert.equal(result.etaSeconds, null);
});

test("live progress polls require admin, project safe fields and never traverse the catalogue", async t => {
  const jwt = require("jsonwebtoken");
  const User = require("../models/User");
  const id = "a".repeat(24);
  const user = { _id: "b".repeat(24), role: "customer" };
  const saved = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "synthetic-fixture";
  t.after(() => {
    if (saved === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = saved;
  });
  t.mock.method(jwt, "verify", () => ({ userId: user._id }));
  t.mock.method(User, "findById", () => ({ select: () => user }));
  const reads = t.mock.method(Connection, "findById", key => ({
    select(fields) {
      assert.doesNotMatch(fields, /credential|mrpDraft/);
      return { lean: () => key === id ? { ...source, configurationRevision: 5 } : null };
    },
  }));
  t.mock.method(Job, "findOne", q => ({
    select(fields) {
      assert.doesNotMatch(fields, /\b(lease|cursor|staged|visited|scope|sourceEtag|createdBy)\b/);
      return this;
    },
    sort(order) { assert.deepEqual(order, { _id: -1 }); return this; },
    lean() { return q.connection === id ? { ...current, _id: "4".repeat(24) } : null; },
  }));
  const catalog = t.mock.method(Listing, "aggregate", () => assert.fail("heavy poll"));
  const router = require("../routes/partnerRoutes").router();
  const request = (headers = {}, key = id) => new Promise((resolve, reject) => {
    const req = { url: "/repair/progress", method: "GET", headers, query: { source: key } };
    const res = {
      code: 200, status(n) { this.code = n; return this; },
      set(name, val) { this[name] = val; return this; },
      json(data) { resolve({ code: this.code, cache: this["Cache-Control"], data }); },
    };
    router.handle(req, res, e => reject(e || Error("Missing route")));
  });
  const auth = { authorization: "Bearer controlled-token" };
  assert.equal((await request()).code, 401);
  assert.equal((await request(auth)).code, 403);
  user.role = "admin";
  assert.equal((await request(auth, { $ne: id })).code, 400);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await request(auth, "b".repeat(24))).code, 404);
  const ok = await request(auth);
  assert.equal(ok.code, 200);
  assert.equal(ok.cache, "private, no-store");
  assert.equal(ok.data.job._id, ok.data.scan.id);
  assert.equal(ok.data.revision, 5);
  assert.equal(ok.data.scan.inspectedProducts, 20);
  assert.equal(catalog.mock.callCount(), 0);
});
