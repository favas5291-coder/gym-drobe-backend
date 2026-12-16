"use strict";

const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { Samples } = require("../../models/Performance");
const { activeReaders, beginQuote } = require("./checkoutLoad");

const minute = 60000;
const targets = { LCP:2500, INP:200, CLS:0.1, TTFB:800, Batch:null, RoutePaint:null, Image:null };
const apiTargets = { Product:300, Search:400, Catalogue:800, Quote:3000 };
const pages = new Set(["home","shop","search","product","cart","checkout","other"]);
const devices = new Set(["mobile","desktop"]);
const probeId = randomUUID();

function isProbe(req) {
  return ["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress) &&
    req.headers?.["x-gymdrobe-probe"] === probeId;
}

function apiName(method, path) {
  if (method === "GET") {
    if (path === "/api/products") return "Catalogue";
    if (/^\/api\/products\/[^/]+$/.test(path) && path !== "/api/products/admin") return "Product";
  }
  if (method === "POST") {
    if (path === "/api/products/search-suggestions") return "Search";
    if (path === "/api/payments/checkout/quote") return "Quote";
  }
}

function valid(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 3 ||
      !devices.has(body.device) || !pages.has(body.page) ||
      !body.metrics || typeof body.metrics !== "object" || Array.isArray(body.metrics))
    return false;
  const entries = Object.entries(body.metrics);
  return entries.length > 0 && entries.every(([key,value]) =>
    Object.hasOwn(targets, key) && Number.isFinite(value) &&
    value >= 0 && value <= (key === "CLS" ? 100 : 120000));
}

// Nearest-rank percentiles for discrete times (rounded to ms) and shifts (0.001).
function percentile(counts, api) {
  const bins = Object.keys(counts).map(Number).sort((a,b) => a - b);
  const samples = bins.reduce((sum,bin) => sum + counts[bin], 0);
  if (!samples) return;
  function at(q) {
    let rank = Math.ceil(samples * q);
    for (const bin of bins) if ((rank -= counts[bin]) <= 0) return bin;
  }
  return {p75:at(0.75), samples, ...(api && {p50:at(0.5), p95:at(0.95)})};
}

function accumulate(combined, histograms) {
  for (const [key,counts] of Object.entries(histograms)) {
    const bins = combined[key] ||= {};
    for (const [bin,n] of Object.entries(counts)) bins[bin] = (bins[bin] || 0) + n;
  }
}

function distributions(combined) {
  const field = [], apis = [], diagnostics = [], errors = [];
  for (const [key,bins] of Object.entries(combined)) {
    const [origin,metric,group] = key.split("_");
    if (origin === "error") {
      errors.push({name:metric,client:bins[1] || 0,server:bins[2] || 0,timeout:bins[3] || 0,closed:bins[4] || 0});
      continue;
    }
    const values = percentile(bins, origin === "api");
    if (!values) continue;
    if (origin === "api") apis.push({name:metric,...values,target:apiTargets[metric]});
    else if (origin === "timing") diagnostics.push({name:metric + " · " + group,...values});
    else if (devices.has(origin) && Object.hasOwn(targets,metric)) field.push({device:origin,metric,...values,
      p75:metric === "CLS" ? values.p75 / 1000 : values.p75,target:targets[metric]});
  }
  return {field, apis, diagnostics, errors};
}

// Two non-overlapping windows with enough observations on the same device.
// Client samples are advisory only. They cannot authorize a repair.
function fieldTrends(previous, recent, asOf) {
  const trends = [];
  for (const {device,metric,samples,p75,target} of recent) {
    if (!target || samples < 20) continue;
    const older = previous.find(row => row.device === device && row.metric === metric);
    if (!older || older.samples < 20 || (older.p75 > target) !== (p75 > target)) continue;
    trends.push({device,metric,over:p75 > target,samples,previousSamples:older.samples,
      p75,previousP75:older.p75,target,since:new Date(+asOf - 30 * minute)});
  }
  return trends;
}

async function readings(asOf, minutes = 1440) {
  // Bound memory independently of the number of visits and app replicas.
  const merged = {}, recent = {}, previous = {}, releases = new Map();
  const cursor = Samples.find({at:{$gt:new Date(+asOf - minutes * minute),$lte:asOf}})
    .select("histograms at release -_id").sort({at:-1}).maxTimeMS(5000).lean().cursor({batchSize:60});
  for await (const row of cursor) {
    if (minutes > 30) accumulate(merged,row.histograms);
    // For health checks retain only the two latest backend releases within
    // the recent window. This separates a rollout from its predecessor.
    if ((minutes > 30 || asOf - row.at < 15 * minute) &&
        /^[a-f0-9]{12}$/.test(row.release) && (releases.has(row.release) || releases.size < 2)) {
      if (!releases.has(row.release)) releases.set(row.release, {});
      const timings = Object.entries(row.histograms).filter(([key]) =>
        /^api_(?:Catalogue|Product|Search|Quote)$/.test(key) || /^mobile_(?:LCP|INP|CLS|Batch)$/.test(key));
      accumulate(releases.get(row.release),Object.fromEntries(timings));
    }
    if (asOf - row.at < 15 * minute) accumulate(recent,row.histograms);
    else if (asOf - row.at < 30 * minute) accumulate(previous,row.histograms);
  }
  const latest = distributions(recent);
  return { ...distributions(merged), recentApis:latest.apis,
    fieldTrends:fieldTrends(distributions(previous).field,latest.field,asOf),
    releases:Array.from(releases, ([release,bins]) => {
      const {apis, field} = distributions(bins);
      return {release, apis, mobile:field};
    }) };
}

function meter(save = doc => Samples.create(doc), commit) {
  const release = /^[a-f0-9]{40}$/.test(commit) ? commit.slice(0,12) : null;
  let histograms = {}, timer, writing, stopped = false;
  let slot, accepted = 0, responses = 0;
  function admit(browser) {
    const current = Math.floor(Date.now() / minute);
    if (slot !== current) {
      accepted = responses = 0;
      slot = current;
    }
    // A burst of untrusted browser reports cannot displace server samples.
    return !stopped && (browser ? ++accepted <= 1200 : ++responses <= 10000);
  }
  function schedule() {
    if (!writing && !timer && !stopped)
      timer = setTimeout(flush,minute).unref();
  }
  function record(key, value) {
    const bins = histograms[key] ||= {};
    const bin = Math.round(Math.max(0,Math.min(120000,value)));
    bins[bin] = (bins[bin] || 0) + 1;
    schedule();
  }
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (writing) return writing;
    if (!Object.keys(histograms).length) return;
    const doc = {at:new Date(), histograms, ...(release && {release})};
    histograms = {};
    writing = Promise.resolve().then(() => save(doc))
      .catch(() => console.warn("Speed samples could not be recorded."))
      .finally(() => {
        writing = undefined;
        if (Object.keys(histograms).length) schedule();
      });
    return writing;
  }
  function observe(req,res,next) {
    const name = apiName(req.method,req.path);
    // Prioritise payment and reconciliation while active, without collecting
    // their routes or status codes in telemetry.
    if (!name && req.method === "POST" &&
        /^\/api\/(?:payment-webhooks(?:\/|$)|payments\/razorpay\/(?:verify|order|check)\/?$)/.test(req.path) &&
        !isProbe(req)) {
      const release = beginQuote();
      res.once("finish", () => release(res.statusCode));
      res.once("close", () => release());
    }
    if (name && !isProbe(req)) {
      const began = performance.now();
      const startup = process.uptime() < 30;
      const overlap = activeReaders() > 0;
      const releaseQuote = name === "Quote" && beginQuote();
      let ended = false;
      function end(closed) {
        if (ended) return;
        ended = true;
        const elapsed = performance.now() - began;
        if (releaseQuote) releaseQuote(closed ? 0 : res.statusCode, elapsed);
        if (!admit(false)) return;
        const status = res.statusCode;
        if (closed || status >= 400) {
          // Disjoint buckets. A disconnect is not proof of a timeout.
          record("error_" + name, closed ? 4 : status === 408 || status === 504 ? 3 : status >= 500 ? 2 : 1);
        } else if (status >= 200 && status < 300) {
          record("api_" + name, elapsed);
          record("timing_" + name + (startup ? "_Starting" : "_Warm"), elapsed);
          if (name === "Quote") record(overlap ? "timing_Quote_Scanning" : "timing_Quote_Idle", elapsed);
          if (name === "Catalogue") {
            for (const entry of String(res.getHeader?.("server-timing") || "").split(",")) {
              const match = /^(catalogue|products);dur=([0-9]{1,6}(?:\.[0-9]+)?)$/.exec(entry.trim());
              if (match) {
                const view = match[1] === "catalogue" ? "Cards" : "Products";
                record("timing_Database_" + view, Number(match[2]));
                record("timing_Response_" + view, elapsed);
                break;
              }
            }
          }
        }
      }
      res.once("finish",() => end(false));
      res.once("close",() => end(true));
    }
    next();
  }
  function vitals(req,res) {
    if (!["https://www.gymdrobe.com","https://gymdrobe.com","https://localhost","capacitor://localhost"].includes(req.get("origin")))
      return res.status(403).end();
    if (req.get("sec-gpc") === "1" || req.get("dnt") === "1") return res.status(204).end();
    if (!valid(req.body)) return res.status(400).end();
    if (!admit(true)) return res.status(429).end();
    for (const [metric,value] of Object.entries(req.body.metrics))
      record(req.body.device + "_" + metric, value * (metric === "CLS" ? 1000 : 1));
    return res.status(204).end();
  }
  async function close() {
    stopped = true;
    await writing;
    await flush();
  }
  // Time from this process starting to its HTTP listener. Upstream hosting
  // delays before process startup cannot be inferred here.
  const listening = () => record("timing_Server_Startup", performance.now());
  return {observe, vitals, close, listening};
}

module.exports = {accumulate, meter, isProbe, probeId, apiName, valid, readings, distributions, fieldTrends};
