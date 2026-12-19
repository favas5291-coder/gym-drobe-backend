"use strict";

const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { Sweep } = require("../../models/Performance");
const { meter, isProbe, readings } = require("./speedSamples");
const { checks, probes, production } = require("./speedProbes");

const minute = 60000;
const browser = meter(undefined, process.env.RENDER_GIT_COMMIT);

async function measure(definition, previous, now, probe, clock = () => performance.now()) {
  const {name,intervalMinutes,target} = definition;
  if (previous && now - previous.checkedAt < intervalMinutes * minute - 1000)
    return previous;
  const began = clock();
  let result, timedOut = false;
  try { result = await probe(); }
  catch (error) {
    timedOut = error?.name === "TimeoutError" || error?.code === 50 || error?.code === "ETIMEDOUT";
    result = false;
  }
  const ms = Math.max(0,Math.round(clock() - began));
  // No permitted image URL means no observation. Never call it fast or down.
  if (result === null) return {name,checkedAt:now,ms:null,status:"pending",failures:0};
  const status = !result ? "failed" : ms > target ? "slow" : "ok";
  const failures = status === "ok" ? 0 : (previous?.failures || 0) + 1;
  return {name,checkedAt:now,ms,status,failures,...(timedOut && {timedOut})};
}

function summarize(row, now) {
  const lastCheckAt = row?.completedAt || null;
  const stale = lastCheckAt && now - lastCheckAt > 2 * minute;
  const list = checks.map(definition => {
    const current = row?.checks?.find(value => value.name === definition.name);
    if (!current) return {...definition,checkedAt:null,ms:null,status:"pending",failures:0};
    const overdue = now - current.checkedAt > (definition.intervalMinutes + 1) * minute;
    return {...definition, ...current, status:overdue ? "missed" : current.status};
  });
  const missed = list.filter(c => c.status === "missed").length;
  const failing = list.filter(c => c.failures >= 2 && c.status !== "missed").length;
  return {
    lastCheckAt, checks:list, missed, failing,
    status:!lastCheckAt ? "starting" : stale ? "stale" : failing || missed ? "degraded" : "healthy",
  };
}

const latest = (asOf) => Sweep.findOne({completedAt:{$lte:asOf,$type:"date"}})
  .sort({_id:-1}).select("checks completedAt").maxTimeMS(3000).lean();

// Only timings measured on this server can trigger departmental recovery.
// Submitted browser data is useful for diagnosis, never a control signal.
function overTarget(row) {
  return row.samples >= 20 && row.p75 > row.target;
}
function regressions(apis) {
  return apis.filter(overTarget).length;
}

function current(row, asOf, recentApis) {
  const result = summarize(row,asOf);
  result.slowApis = regressions(recentApis);
  result.slowGroups = recentApis.filter(overTarget)
    .map(({name,samples,p75,target}) => ({name,samples,p75,target}));
  if (result.status === "healthy" && result.slowApis) result.status = "degraded";
  if (!result.lastCheckAt && production(process.env) && process.uptime() > 180) result.status = "stale";
  return result;
}

let nextWindow = 0;
async function health(asOf = new Date()) {
  const [row, {recentApis,fieldTrends,releases}] = await Promise.all([latest(asOf),readings(asOf,30)]);
  if (production(process.env) && +asOf >= nextWindow) {
    nextWindow = +asOf + 5 * minute;
    console.info("Performance monitor window", JSON.stringify({
      minutes:15, asOf, releases, checkoutPriority:require("./checkoutLoad").snapshot(),
    }));
  }
  const {checks:details, ...result} = current(row,asOf,recentApis);
  return { ...result, fieldTrends };
}

function availability(rows) {
  const totals = new Map();
  for (const row of rows) {
    for (const check of row.checks) {
      if (+check.checkedAt !== +row.at || check.status === "pending") continue;
      const data = totals.get(check.name) || {attempts:0,failed:0};
      data.attempts++;
      if (check.status === "failed") data.failed++;
      if (check.timedOut) data.timeouts = (data.timeouts || 0) + 1;
      totals.set(check.name,data);
    }
  }
  return totals;
}

async function report(asOf = new Date()) {
  const [latestSweep, rows, {recentApis,...durations}, publicProductBytes24h] = await Promise.all([
    latest(asOf),
    Sweep.find({at:{$gte:new Date(+asOf - 1440 * minute)},completedAt:{$type:"date",$lte:asOf}})
      .sort({_id:-1}).limit(1440).select("at checks").maxTimeMS(4000).lean(),
    readings(asOf),
    require("./traffic").volume(asOf).catch(() => null),
  ]);
  const counts = availability(rows);
  const result = current(latestSweep,asOf,recentApis);
  for (const check of result.checks) {
    const totals = counts.get(check.name);
    check.attempts = totals?.attempts || 0;
    check.timeouts = totals?.timeouts || 0;
    check.uptimePct = totals ?
      Math.round(10000 * (totals.attempts - totals.failed) / totals.attempts) / 100 : null;
  }
  return {...result, ...durations, publicProductBytes24h, checkoutPriority:require("./checkoutLoad").snapshot()};
}

async function tick(now = new Date()) {
  if (!production(process.env)) return null;
  return sweep(now, await latest(now), Sweep, probes);
}

async function sweep(now, previous, store, makeProbes) {
  const slot = Math.floor(+now / minute);
  const token = randomUUID();
  if (previous?._id >= slot) return null;
  const until = new Date(+now + 25000);
  try {
    await store.findOneAndUpdate({
      _id:slot, completedAt:null, until:{$lte:now},
    },{$set:{at:now,until,token}},{upsert:true,maxTimeMS:3000});
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }
  const run = makeProbes();
  const results = await Promise.all(checks.map(definition =>
    measure(definition, previous?.checks.find(c => c.name === definition.name),
      now,run[definition.name])));
  const completedAt = new Date();
  const saved = await store.updateOne({
    _id:slot,token,completedAt:null,until:{$gt:completedAt},
  },{$set:{checks:results,completedAt},$unset:{token:1,until:1}}, {maxTimeMS:3000});
  if (saved.matchedCount !== 1) return null;
  return summarize({completedAt,checks:results},completedAt);
}

function start() {
  let timer, stopped = false, work;
  function poll() {
    const began = Date.now();
    work = tick().then(result => {
      if (!result) return;
      const {status,failing,missed} = result;
      const count = result.checks.filter(c => c.status === "ok").length;
      const samples = result.checks.map(c => c.name + "=" +
        (c.status === "ok" ? c.ms : c.status + (c.ms == null ? "" : "/" + c.ms)));
      console.info("Performance monitor", JSON.stringify({status,failing,missed,ok:count,samples}));
    }).catch(() => console.warn("Performance checks could not be committed."))
      .finally(() => {
        if (!stopped) timer = setTimeout(poll,Math.max(5000,minute - (Date.now() - began))).unref();
      });
  }
  if (production(process.env)) timer = setTimeout(poll,15000).unref();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await Promise.all([work,browser.close()]);
  };
}

module.exports = {sweep, regressions, start, tick, health, report, isProbe, listening:browser.listening,
  vitals:browser.vitals, observe:browser.observe, measure, summarize, availability};
