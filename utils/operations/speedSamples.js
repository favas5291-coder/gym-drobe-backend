"use strict";

const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { Samples } = require("../../models/Performance");

const minute = 60000;
const targets = { LCP:2500, INP:200, CLS:0.1, TTFB:800 };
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

// Nearest-rank p75 for discrete times (rounded to ms) and shifts (0.001).
function percentile(counts) {
  const bins = Object.keys(counts).map(Number).sort((a,b) => a - b);
  const samples = bins.reduce((sum,bin) => sum + counts[bin], 0);
  let rank = Math.ceil(samples * 0.75);
  for (const bin of bins) if ((rank -= counts[bin]) <= 0) return {p75:bin, samples};
}

function accumulate(combined, histograms) {
  for (const [key,counts] of Object.entries(histograms)) {
    const bins = combined[key] ||= {};
    for (const [bin,n] of Object.entries(counts)) bins[bin] = (bins[bin] || 0) + n;
  }
}

function distributions(combined) {
  const field = [], apis = [];
  for (const [key,bins] of Object.entries(combined)) {
    const [origin,metric] = key.split("_");
    const values = percentile(bins);
    if (!values) continue;
    if (origin === "api") apis.push({name:metric,...values,target:apiTargets[metric]});
    else field.push({device:origin,metric,...values,
      p75:metric === "CLS" ? values.p75 / 1000 : values.p75,target:targets[metric]});
  }
  return {field, apis};
}

async function readings(asOf, minutes = 1440) {
  // Bound memory independently of the number of visits and app replicas.
  const merged = {}, recent = {};
  const cursor = Samples.find({at:{$gte:new Date(+asOf - minutes * minute),$lte:asOf}})
    .select("histograms at -_id").maxTimeMS(5000).lean().cursor({batchSize:60});
  for await (const row of cursor) {
    if (minutes > 15) accumulate(merged,row.histograms);
    if (asOf - row.at <= 15 * minute) accumulate(recent,row.histograms);
  }
  return { ...distributions(merged), recentApis:distributions(recent).apis };

}

function meter(save = doc => Samples.create(doc)) {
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
    const doc = {at:new Date(), histograms};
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
    if (name && !isProbe(req)) {
      const began = performance.now();
      res.once("finish",() => {
        if (res.statusCode >= 200 && res.statusCode < 300 && admit(false))
          record("api_" + name, performance.now() - began);
      });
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
  return {observe, vitals, close};
}

module.exports = {accumulate, meter, isProbe, probeId, apiName, valid, readings, distributions};
