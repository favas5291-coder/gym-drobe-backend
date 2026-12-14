"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { evaluate } = require("../utils/operations/supervisor");
const { meter, degradation } = require("../utils/operations/traffic");

test("the supervisor keeps only group counts, prioritizes orders and carries open incidents forward", () => {
  const now = new Date();
  const first = evaluate({
    blocked: Array(130).fill("private"),
    workers: ["pricing"],
    uncertain: ["private-transaction"],
    urgent: [["private-order", "private-reason"]],
  }, null, now);
  assert.deepEqual(first.issues.map((row) => [row.code, row.count]), [
    ["uncertain", 1], ["urgent", 1], ["workers", 1], ["blocked", 101],
  ]);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  const later = new Date(+now + 3 * 60000);
  const next = evaluate({ workers: ["pricing"], support: ["private-ticket"] }, first, later);
  assert.equal(next.issues.find(({code}) => code === "workers").since, now);
  assert.equal(next.issues.find(({code}) => code === "support").since, later);
  assert.deepEqual(next.cleared, ["uncertain", "urgent", "blocked"]);
});

test("catalogue monitoring records completed GETs only, with a single anonymous write", async () => {
  const rows = [];
  let elapsed = 0, hits = 0;
  const monitor = meter((row) => rows.push(row), () => elapsed);
  for (const [method, statusCode, duration] of [
    ["GET", 200, 1000], ["GET", 503, 30], ["POST", 500, 20],
  ]) {
    const res = Object.assign(new EventEmitter(), { statusCode });
    monitor.observe({ method, path: "/test-private", headers: { authorization: "private" } },
      res, () => { hits++; });
    elapsed += duration;
    res.emit("finish");
  }
  assert.equal(hits, 3);
  assert.equal(rows.length, 0);
  await monitor.stop();
  assert.equal(rows.length, 1);
  const [{ at, ...rest }] = rows;
  assert.equal(+at % 60000, 0);
  assert.deepEqual(rest, { requests: 2, elapsedMs: 1030, serverErrors: 1, slow: 1 });
});

test("latency and error thresholds require a minimum sample size", () => {
  assert.equal(degradation(null), false);
  assert.equal(degradation({ requests: 19, serverErrors: 12 }), false);
  assert.equal(degradation({ requests: 20, serverErrors: 1 }), true);
  assert.equal(degradation({ requests: 20, slowResponses: 4 }), true);
  assert.equal(degradation({ requests: 21, slowResponses: 4, serverErrors: 1 }), false);
});

const recovery = require("../utils/operations/recovery");

test("preview recovery separates upstream stock observations from buying eligibility", () => {
  const now = new Date();
  const base = {
    problem: "A verified MRP is missing.", expires: +now + 50000,
    pending: "price", states: ["sold", "available"],
  };
  assert.deepEqual(recovery.classify(base, now), { reason: "mrp", stock: "withStock", missingMRP: true });
  assert.equal(recovery.classify({ ...base, states: ["sold", "sold"] }, now).stock, "soldOut");
  for (const fields of [
    { states: ["sold", "preorder"] }, { states: ["backorder"] }, { states: ["sold", "unknown"] },
    { states: [] }, { states: null }, { expires: +now }, { expires: Infinity }, { failed: true },
    { pending: "unrecognized" },
  ]) assert.equal(recovery.classify({ ...base, ...fields }, now).stock, "unknown");
});

test("grouping counts each listing once and preserves additional supplier evidence requirements", () => {
  const now = new Date();
  const first = "a".repeat(24), other = "b".repeat(24);
  const base = {
    connection: first, pending: "stock", expires: +now + 1000,
    lastVerified: now, states: ["available"], credential: "private-feed-key",
  };
  const report = recovery.build(now);
  report.listing({ ...base, connection: other, states: ["sold"], problem: "private-origin" });
  report.listing({ ...base, problem: "Official variant prices disagree.", mrpMissing: true });
  report.listing({ ...base, problem: "Confirm single-unit fulfilment or connect a quantity feed." });
  report.listing({ ...base, problem: "Connect an authoritative inventory feed.", states: [] });
  report.event({ _id: { connection: first, type: "purchase-recovered" }, count: 2, last: now });
  report.event({ _id: { connection: first, type: "purchase-paused" }, count: 1, last: now });
  const result = report.report([
    { _id: first, brand: "COITONIC", credential: "private-key", origin: "https://private.test" },
    { _id: other, brand: "private@mail.test", name: "https://private.test" },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(result.totals.restricted, 4);
  assert.equal(result.totals.withStock, 2);
  assert.equal(result.totals.soldOut, 1);
  assert.equal(result.totals.unknown, 1);
  assert.equal(result.totals.missingMRP, 1);
  assert.equal(result.totals.recovered24h, 2);
  assert.equal(result.totals.paused24h, 1);
  assert.equal(result.brands[0].name, "COITONIC");
  assert.equal(result.brands[0].lastTransition, now);
  assert.equal(result.brands[0].lastVerified, now);
  assert.deepEqual(result.brands[0].reasons.map((r) => r.code), ["conflict", "units", "feed"]);
  assert.equal(result.brands[1].name, "Brand bbbbbb");
  assert.equal(result.totals.reasons.reduce((n, r) => n + r.restricted, 0), 4);
});
