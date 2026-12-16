"use strict";

const { performance } = require("node:perf_hooks");

function threshold(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

// Only locally measured server signals can lower capacity. No browser metric,
// product fields, URL, customer ID or request body enters this controller.
function createLoad({
  env = process.env, clock = () => performance.now(), rss = process.memoryUsage.rss,
  memory = process.constrainedMemory?.(),
} = {}) {
  const quoteMs = threshold(env.PARTNER_SLOW_QUOTE_MS, 3000);
  const poolWaitMs = threshold(env.PARTNER_DB_WAIT_MS, 250);
  const bytes = threshold(env.PARTNER_RSS_LIMIT_MB, 0) * 1048576 ||
    (memory ? memory * 0.85 : Infinity);
  const stepMs = threshold(env.PARTNER_RECOVERY_STEP_MS, 15000);
  const saturated = new Set();
  let readers = 0, extra = 0, quotes = 0, deferred = 0;
  let reason = null, lastPressure = -Infinity, draftWaiting = null;

  function reduce(cause) {
    lastPressure = clock();
    reason = cause;
  }

  function beginQuote() {
    quotes++;
    let finished = false;
    const expiry = setTimeout(done, 15000).unref();
    function done(status, elapsed) {
      if (finished) return;
      finished = true;
      quotes--;
      clearTimeout(expiry);
      // Invalid selections and declined payments are not server incidents.
      if (status >= 500 || status === 408) reduce("errors");
      else if (status >= 200 && status < 300 && elapsed >= quoteMs) reduce("latency");
    }
    return done;
  }

  function capacity() {
    if (saturated.size) reduce("database");
    if (rss() >= bytes) reduce("memory");
    if (quotes) return 0;
    return Math.min(3, Math.floor((clock() - lastPressure) / stepMs));
  }

  function snapshot() {
    const optionalLimit = capacity();
    return {
      state: optionalLimit === 3 ? "normal" : optionalLimit ? "recovering" : "protecting",
      reason: quotes ? "checkout" : optionalLimit === 3 ? null : reason,
      quotesInFlight: quotes, activeReaders: readers, optionalLimit, deferred,
    };
  }

  async function readPage(work, optional = false) {
    if (optional) {
      const limit = capacity();
      // A waiting private batch gets the next free slot after a minute.
      // In a long cooldown allow one page on an otherwise idle reader pool.
      const waiting = draftWaiting != null && clock() - draftWaiting >= 60000;
      const draft = optional === "draft";
      const borrowIdle = draft && waiting && !readers && !quotes && !saturated.size && rss() < bytes;
      if (!borrowIdle && (extra >= limit || (waiting && !draft && extra + 1 >= limit))) {
        if (draft) draftWaiting ??= clock();
        deferred++;
        return false;
      }
      if (draft) draftWaiting = null;
      extra++;
    }
    readers++;
    try { return await work(); }
    finally {
      readers--;
      if (optional) extra--;
    }
  }

  // Use the MongoDB driver's public monitoring events. Pool size is per
  // server, so never sum connections across members of a replica set.
  function watchPool(client) {
    const counts = new Map();
    const limit = Math.ceil((client.options?.maxPoolSize || Infinity) * 0.85);
    const handlers = {
      connectionCheckedOut({address, durationMS}) {
        const count = (counts.get(address) || 0) + 1;
        counts.set(address, count);
        if (count >= limit) saturated.add(address);
        if (durationMS >= poolWaitMs || count >= limit) reduce("database");
      },
      connectionCheckedIn({address}) {
        const count = counts.get(address) || 0;
        if (count - 1 < limit) saturated.delete(address);
        if (count > 1) counts.set(address, count - 1);
        else counts.delete(address);
      },
      connectionCheckOutFailed() { reduce("database"); },
      connectionPoolClosed({address}) { counts.delete(address); saturated.delete(address); },
    };
    for (const [event, handler] of Object.entries(handlers)) client.on(event, handler);
    return () => {
      for (const [event, handler] of Object.entries(handlers)) client.off(event, handler);
      counts.clear();
      saturated.clear();
    };
  }

  // Standalone readers cannot see in-flight requests. Consume recent,
  // committed API observations without polling on the shopping path.
  let lastSampleAt = 0;
  async function sampleRemote() {
    const { Samples } = require("../../models/Performance");
    const now = Date.now();
    const rows = await Samples.find({ at: { $gt: new Date(Math.max(lastSampleAt, now - 90000)), $lte: new Date(now) } })
      .select("at histograms.api_Quote histograms.error_Quote -_id").sort({at:-1}).limit(32).maxTimeMS(1500).lean();
    if (!rows.length) return;
    lastSampleAt = +rows[0].at;
    for (const { histograms: h } of rows) {
      if (h?.error_Quote?.[2] || h?.error_Quote?.[3]) reduce("errors");
      else if (Object.keys(h?.api_Quote || {}).some(ms => Number(ms) >= quoteMs)) reduce("latency");
    }
  }
  return { beginQuote, readPage, activeReaders: () => readers, snapshot, watchPool, sampleRemote };
}

module.exports = { ...createLoad(), createLoad };
