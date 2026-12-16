"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { randomBytes } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const { meter, probeId, distributions, valid, readings, fieldTrends } = require("../utils/operations/speedSamples");
const { beginQuote, readPage, activeReaders } = require("../utils/operations/checkoutLoad");
const { measure, availability } = require("../utils/operations/performance");
const { assess } = require("../utils/operations/serviceMonitor");
const { plan, persist } = require("../utils/operations/dispatch");
const { caseNote, eligible } = require("../utils/operations/founderNotes");
const { Task, Event } = require("../models/DepartmentCase");
const { Samples } = require("../models/Performance");

test("metrics use fixed names, disjoint errors and bounded local demand signals", async () => {
  const docs = [];
  const m = meter(doc => docs.push(doc), "f".repeat(40));
  const simulate = (statusCode, quote = false, probe = false) => {
    const res = Object.assign(new EventEmitter(), {
      statusCode, getHeader: () => "private;dur=1, catalogue;dur=34.4, serialize;dur=30",
    });
    m.observe({
      path: quote ? "/api/payments/checkout/quote" : "/api/products", method: quote ? "POST" : "GET",
      headers: probe ? {"x-gymdrobe-probe":probeId} : {}, socket:{remoteAddress:"127.0.0.1"},
    }, res, () => {});
    return res;
  };
  await readPage(async () => {
    const checkout = simulate(200, true);
    assert.equal(await readPage(() => assert.fail("unnecessary second reader"), true), false);
    assert.equal(await readPage(() => "primary"), "primary");
    checkout.emit("finish");
    checkout.emit("close");
    assert.equal(await readPage(() => true, true), true);
  });
  assert.equal(activeReaders(), 0);
  const probe = simulate(200,true,true);
  assert.equal(await readPage(() => true, true), true);
  probe.emit("finish");
  for (const code of [200, 408, 504, 500, 409]) {
    const res = simulate(code);
    res.emit("finish");
    res.emit("close");
  }
  simulate(200).emit("close");
  await m.close();
  const { errors, diagnostics, apis } = distributions(docs[0].histograms);
  assert.deepEqual(errors, [{name:"Catalogue",client:1,server:1,timeout:2,closed:1}]);
  assert.equal(diagnostics.find(row => row.name === "Database · Cards").p75,34);
  assert.equal(diagnostics.find(row => row.name === "Response · Cards").samples,1);
  assert.equal(diagnostics.find(row => row.name === "Quote · Scanning").samples,1);
  assert.equal(apis.find(row => row.name === "Quote").samples,1);
  assert.equal(docs[0].release,"f".repeat(12));
  assert.doesNotMatch(JSON.stringify(docs),/private|127\.0|payments|serialize/);
  const check = metrics => valid({page:"shop",device:"mobile",metrics});
  assert.ok(check({Batch:333,RoutePaint:99,Image:455}));
  assert.equal(check({Batch:99,product:"private"}),false);
  assert.equal(check({api_Quote:19}),false);
});

test("a stuck or failed request cannot permanently starve a catalogue reader", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const end = beginQuote();
  t.mock.timers.tick(16000);
  end();
  await assert.rejects(readPage(() => { throw Error("interrupted"); }, true));
  assert.equal(activeReaders(),0);
});

test("probe timeouts count once and a missed period is never an attempt", async () => {
  const now = new Date();
  const def = {name:"read", target:800, intervalMinutes:5};
  const failed = await measure(def, null, now, async () => { throw Object.assign(Error(), {code:50}); });
  const counts = availability([{at:now,checks:[failed]}, {at:new Date(+now + 60000), checks:[failed]}]);
  assert.deepEqual(counts.get("read"), {attempts:1, failed:1, timeouts:1});
});

test("one slow window, too few observations and device changes cannot raise a speed incident", () => {
  const r = {metric:"CLS",device:"mobile",p75:0.12,target:0.1,samples:20};
  for (const diff of [{samples:19},{device:"desktop"},{p75:0.1},{metric:"LCP"}])
    assert.deepEqual(fieldTrends([r],[{...r,...diff}],new Date()), []);
});

const port = process.env.GYMDROBE_WATCHDOG_MONGO_PORT;
test("sustained regression routes privately, stays open without samples, verifies after fresh windows and reopens", {
  skip: !port && "Use a disposable localhost rs0 replica.",
}, async () => {
  assert.match(port,/^\d{4,5}$/);
  const db = "gymdrobe_fixture_timing_" + randomBytes(8).toString("hex");
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + db + "?replicaSet=rs0&directConnection=true",
    { serverSelectionTimeoutMS:3000 });
  try {
    const at = new Date(), min = 60000;
    const windows = async (time, ms) => Samples.insertMany([20, 5].map((offset, i) => ({
      at:new Date(+time - offset * min), release:(i ? "a" : "b").repeat(12),
      histograms:{mobile_LCP:{[ms]:20},api_Catalogue:{[ms/10]:21}},
    })));
    async function pass(now) {
      const report = await readings(now);
      assert.equal(report.releases.length,2);
      const services = assess(now, [], {}, {fieldTrends:report.fieldTrends,lastCheckAt:now,status:"healthy",failing:0,missed:0});
      assert.equal(services.speed.retry,false);
      const actions = await plan({services}, {}, now);
      await mongoose.connection.transaction(session => persist(actions, now, session));
      return Task.findById("vitals:mobile:LCP").lean();
    }
    await windows(at,3000);
    const recent = await readings(at,30);
    assert.equal(recent.releases.length,1);
    assert.equal(recent.releases[0].release,"a".repeat(12));
    assert.equal(recent.releases[0].mobile[0].p75,3000);
    assert.equal(recent.releases[0].apis[0].p95,300);
    const first = await pass(at);
    assert.equal(first.owner,"Performance and speed manager");
    const note = caseNote(await Event.findOne().lean(), first);
    assert.equal(eligible(note,{emailEnabled:true,grant:"yes",since:new Date(0)},at),false);
    assert.equal((await pass(new Date(+at + 31 * min))).state,"verifying");
    assert.equal((await pass(new Date(+at + 34 * min))).state,"verifying");
    const later = new Date(+at + 65 * min);
    await windows(later,2500);
    assert.equal((await pass(later)).state,"resolved");
    const again = new Date(+later + 35 * min);
    await windows(again,3100);
    assert.equal((await pass(again)).reopens,1);
  } finally {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
