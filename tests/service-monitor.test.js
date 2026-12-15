"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { assess, recover } = require("../utils/operations/serviceMonitor");

const now = new Date("2026-10-01T00:00:00Z");
const past = new Date(+now - 7 * 60000);
const delivery = { pending: 3, failed: 0, pushReady: false };
const speed = { lastCheckAt: now, status: "healthy", failing: 0, missed: 0 };
const ok = ["communications", "founder"].map(_id => ({ _id, heartbeat: now, lastWork: now }));

test("supervision distinguishes no data, disabled push, stale leases and failed deliveries", () => {
  const good = assess(now, ok, delivery, speed, 600);
  assert.ok(Object.values(good).every(signal => signal.healthy && !signal.alert));
  assert.match(good.communications.detail, /push not configured/);
  const missing = assess(now, null, null, null, 600);
  assert.ok(Object.values(missing).every(s => s.alert && !s.healthy && !s.retry));
  const partial = assess(now, ok, { ...delivery, failed: 4 }, { ...speed, status: "degraded" }, 600);
  assert.equal(partial.communications.count, 4);
  assert.equal(partial.speed.alert, true);
  assert.equal(partial.founder.alert, false);
  assert.equal(partial.speed.retry, false);
});

test("do not take over live leases or assume that a standby attempt resolved a case", async () => {
  const stale = assess(now, [
    { ...ok[0], lastWork: past, until: new Date(+now + 5000) },
    { ...ok[1], lastWork: past },
  ], delivery, { ...speed, lastCheckAt: past, status: "stale" }, 600);
  let calls = 0;
  const rows = await recover(stale, {
    founder() { calls++; throw Error("provider failure"); },
    communications() { calls++; },
    speed() { calls++; },
  });
  assert.equal(calls, 2);
  assert.deepEqual(rows, [{id: "founder", deferred: true}, {id: "speed", deferred: false}]);
  assert.ok(Object.values(stale).every(signal => signal.alert && !signal.healthy));
  assert.equal(assess(now, [], delivery, speed, 25).founder.retry, false);
});

test("a traffic alert identifies the affected group even when the synthetic sweep is green", () => {
  const group = {name:"Product",samples:23,p75:490,target:300};
  const report = assess(now, ok, delivery, {...speed,slowApis:1,slowGroups:[
    group, {...group,name:"Search",samples:19}, {...group,name:"/private/123"},
    {...group,name:"Quote",p75:1}, {...group,name:"Catalogue",p75:"unknown"},
  ]}, 600);
  assert.equal(report.speed.status,"Needs review");
  assert.match(report.speed.detail,/15 min p75 · Product 490 ms vs 300 ms target \(23 requests\)/);
  assert.doesNotMatch(report.speed.detail,/private|Search|Quote|Catalogue|unknown/);
  assert.equal(assess(now, ok, delivery, speed, 600).speed.alert,false);
});
