"use strict";
const { performance } = require("node:perf_hooks");
const { payload } = require("../publicProductJson");
const { Traffic } = require("../../models/Operations");

// Aggregate completed catalogue GETs locally. Never keep paths, identifiers,
// headers, queries or user information. No database work on the request path.
function meter(save = (row) => Traffic.create(row), clock = () => performance.now()) {
  let sample, timer, writing, stopped = false;
  function flush() {
    clearTimeout(timer);
    if (writing) return writing;
    if (!sample) return;
    const row = sample;
    sample = null;
    writing = Promise.resolve().then(() => save(row))
      .catch(() => console.warn("Catalogue response metrics unavailable."))
      .finally(() => {
        writing = null;
        if (!stopped && sample) schedule();
      });
    return writing;
  }
  function schedule() {
    const delay = Math.max(1000, +sample.at + 60000 - Date.now());
    timer = setTimeout(flush, delay).unref();
  }
  function observe(req, res, next) {
    if (req.method === "GET") {
      const start = clock();
      res.once("finish", () => {
        if (stopped) return;
        if (!sample) {
          sample = {
            at: new Date(Math.floor(Date.now() / 60000) * 60000),
            requests: 0, elapsedMs: 0, slow: 0, serverErrors: 0,
          };
          if (!writing) schedule();
        }
        const duration = Math.max(0, Math.round(clock() - start));
        sample.requests++;
        const size = res[payload];
        if (res.statusCode === 200 && size) {
          sample.publicBodies = (sample.publicBodies || 0) + 1;
          sample.plainBytes = (sample.plainBytes || 0) + size.original;
          sample.responseBytes = (sample.responseBytes || 0) + size.sent;
        }
        sample.elapsedMs += duration;
        if (duration >= 1000) sample.slow++;
        if (res.statusCode >= 500) sample.serverErrors++;
      });
    }
    next();
  }
  async function stop() {
    stopped = true;
    await writing;
    await flush();
  }
  return { observe, stop };
}

async function summary(range) {
  const [row] = await Traffic.aggregate([
    { $match: { at: range } },
    { $group: {
      _id: null, requests: { $sum: "$requests" }, slowResponses: { $sum: "$slow" },
      serverErrors: { $sum: "$serverErrors" }, total: { $sum: "$elapsedMs" },
    } },
  ]).option({ maxTimeMS: 4000 });
  if (!row?.requests) return null;
  return {
    requests: row.requests, slowResponses: row.slowResponses, serverErrors: row.serverErrors,
    meanResponseMs: Math.round(row.total / row.requests),
  };
}

function degradation(data) {
  if (!data || data.requests < 20) return false;
  return data.slowResponses / data.requests >= 0.2 || data.serverErrors / data.requests >= 0.05;
}

// Public product GET body sizes only. Provider usage includes other services,
// database transfers and other endpoints. Missing samples stay unknown.
async function volume(asOf = new Date()) {
  const since = new Date(+asOf - 86400000);
  const [totals] = await Traffic.aggregate([
    { $match: { at: { $gte: since, $lte: asOf }, publicBodies: { $gt: 0 } } },
    { $group: { _id: null, responses: { $sum: "$publicBodies" },
      original: { $sum: "$plainBytes" }, sent: { $sum: "$responseBytes" },
      first: { $min: "$at" }, last: { $max: "$at" } } },
    { $project: { _id: 0 } },
  ]).option({maxTimeMS:2500});
  return totals || null;
}

module.exports = { meter, summary, degradation, volume };
