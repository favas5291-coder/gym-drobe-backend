"use strict";

// Only search candidates are reusable. Every returned product is re-read
// through the public visibility filter before prices and stock are returned.
function searchCache(build, clock = () => Date.now()) {
  const freshFor = 15000, refreshAt = 90000, maximum = 120000;
  let current, pending, retryAt = 0, generation = 0;
  function invalidate() {
    generation++;
    current = undefined;
    retryAt = 0;
  }
  function refresh() {
    if (!pending) {
      const version = generation;
      pending = Promise.resolve().then(build).then(index => {
        if (version === generation) {
          current = { index, at: clock() };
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
    if (now >= retryAt && (!current || now - current.at >= refreshAt))
      return refresh().catch(() => {});
  }
  async function read() {
    // If a save wins during a cold build, discard it and retry once.
    for (let i = 0; i < 2; i++) {
      const now = clock();
      if (current && now - current.at < maximum) {
        const stale = now - current.at >= freshFor;
        if (stale && now >= retryAt) void refresh().catch(() => {});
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
  return {invalidate, read, start, warm};
}

module.exports = {searchCache};
