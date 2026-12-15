"use strict";

// Only search candidates are reusable. Every returned product is re-read
// through the public visibility filter before prices and stock are returned.
function searchCache(build, clock = () => Date.now()) {
  const freshFor = 15000, refreshAt = 90000, maximum = 120000;
  let current, pending, retryAt = 0, generation = 0;
  // A stock sync can touch hundreds of rows in short succession. Preserve
  // candidate IDs until the next build. The live card read still enforces
  // visibility. Direct admin saves keep their hard invalidation.
  let revision = 0;
  function markChanged() {
    revision++;
  }
  function invalidate() {
    generation++;
    current = undefined;
    retryAt = 0;
  }
  function refresh() {
    if (!pending) {
      const version = generation, snapshot = revision;
      pending = Promise.resolve().then(build).then(index => {
        if (version === generation) {
          current = { index, at: clock(), snapshot };
          retryAt = 0;
        }
      }).catch(err => {
        if (version === generation) retryAt = clock() + 5000;
        throw err;
      }).finally(() => { pending = undefined; });
    }
    return pending;
  }
  function warm() {
    const now = clock();
    if (now >= retryAt && (!current || current.snapshot !== revision || now - current.at >= refreshAt))
      return refresh().catch(() => {});
  }
  async function read() {
    // If a save wins during a cold build, discard it and retry once.
    for (let i = 0; i < 2; i++) {
      const now = clock();
      if (current && now - current.at < maximum) {
        const stale = current.snapshot !== revision || now - current.at >= freshFor;
        if (stale && now >= retryAt && now - current.at >= 3000) void refresh().catch(() => {});
        return {index: current.index, stale};
      }
      if (now < retryAt) throw Error("Search refresh cooling down");
      await refresh();
      if (current) return {index: current.index, stale: false};
    }
    throw Error("Search catalogue changed during refresh");
  }
  function start() {
    let stopped = false, timer;
    async function tick() {
      await warm();
      if (!stopped) timer = setTimeout(tick, 30000).unref();
    }
    timer = setTimeout(tick, 4000).unref();
    return async () => {
      stopped = true;
      clearTimeout(timer);
      await pending?.catch(() => {});
    };
  }
  return {invalidate, markChanged, read, start, warm};
}

module.exports = {searchCache};
