"use strict";
const mongoose = require("mongoose");
const minute = 60_000;

// One minute of counters per process. No individual request attributes, even
// transiently. Multiple processes can contribute to the same minute.
const Access = mongoose.model(
  "OperationsAccess",
  new mongoose.Schema(
    {
      at: { type: Date, required: true, expires: 7 * 86400 },
      requests: { type: Number, required: true },
      denied: { type: Number, required: true },
      limited: { type: Number, required: true },
    },
    {
      strict: "throw", versionKey: false, bufferCommands: false,
      autoCreate: false, autoIndex: false,
    },
  ),
);

// No write without a retention index. A failed index build only disables
// these observations and is retried on a later flush, never at store boot.
let indexed;
async function persist(rows) {
  indexed ||= Access.createIndexes().catch((error) => {
    indexed = null;
    throw error;
  });
  await indexed;
  await Access.insertMany(rows);
}

function meter(save = persist, now = Date.now) {
  const samples = new Map();
  let timer, writing, stopped = false;

  function schedule() {
    if (stopped || timer || writing || !samples.size) return;
    timer = setTimeout(flush, minute - now() % minute).unref();
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (writing || !samples.size) return writing;
    const rows = [...samples.values()];
    samples.clear();
    writing = Promise.resolve()
      .then(() => save(rows))
      .catch(() => console.warn("Access counters unavailable."))
      .finally(() => {
        writing = null;
        schedule();
      });
    return writing;
  }

  // Listen to completed responses only. No changes to authentication,
  // payment handling, rate limiting or the response body.
  function count() {
    if (stopped) return;
    const bucket = Math.floor(now() / minute) * minute;
    if (!samples.has(bucket)) {
      // Bound memory even during prolonged database outages.
      if (samples.size >= 2) samples.delete(samples.keys().next().value);
      samples.set(bucket, { at: new Date(bucket), requests: 0, denied: 0, limited: 0 });
    }
    const sample = samples.get(bucket);
    sample.requests++;
    if (this.statusCode === 401 || this.statusCode === 403) sample.denied++;
    if (this.statusCode === 429) sample.limited++;
    schedule();
  }

  function observe(_req, res, next) {
    if (!stopped) res.once("finish", count);
    next();
  }

  async function stop() {
    stopped = true;
    clearTimeout(timer);
    await writing;
    await flush();
  }

  return { observe, stop };
}

async function summary(range) {
  try {
    const [row] = await Access.aggregate([
      { $match: { at: range } },
      { $group: {
        _id: null,
        requests: { $sum: "$requests" },
        denied: { $sum: "$denied" },
        limited: { $sum: "$limited" },
      } },
    ]).option({ maxTimeMS: 4000 });
    if (!row?.requests) return null;
    return { requests: row.requests, denied: row.denied, limited: row.limited };
  } catch {
    // Missing telemetry is distinct from a confirmed zero and must not
    // prevent the supervisor from running the other checks.
    return null;
  }
}

module.exports = { meter, summary };
