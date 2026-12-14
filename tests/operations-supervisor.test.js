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
