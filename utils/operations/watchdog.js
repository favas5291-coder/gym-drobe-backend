"use strict";

const { randomUUID } = require("node:crypto");
const { Lease } = require("../../models/Operations");
const supervisor = require("./supervisor");

const minute = 60000;
const timeout = 4000;
const id = "supervisor-watchdog";

// Match supervisor.history's two missed three-minute checks. A recent
// attempted run cannot mask a lack of committed progress.
function health(state, now) {
  const age = (date) => date ? Math.max(0, Math.floor((now - date) / 1000)) : null;
  const ageSeconds = age(state?.lastWork);
  const heartbeatSeconds = age(state?.heartbeat);
  const stale = !state?.lastWork || now - state.lastWork > 6 * minute;
  const leased = !!state?.until && state.until > now;
  return { ageSeconds, heartbeatSeconds, stale, leased };
}

function readSupervisor() {
  return Lease.findById("supervisor")
    .select("heartbeat until lastWork -_id").maxTimeMS(timeout).lean();
}

// Previous failure and next due time persist the backoff across process
// restarts. All replicas respect the same delay, capped at 15 minutes.
function backoff(previous) {
  const last = previous?.errorAt ? previous.until - previous.errorAt : 0;
  return Math.min(15 * minute, Math.max(3 * minute, last * 2));
}

async function check(now = new Date()) {
  const token = randomUUID();
  let previous;
  try {
    previous = await Lease.findOneAndUpdate(
      { _id: id, until: { $lte: now } },
      { $set: { token, heartbeat: now, until: new Date(+now + 3 * minute) } },
      { upsert: true, returnDocument: "before", maxTimeMS: timeout },
    );
  } catch (error) {
    if (error.code === 11000) return null; // Another worker or a durable cooldown.
    throw error;
  }

  let signal;
  let result;
  try {
    signal = health(await readSupervisor(), now);
    if (!signal.stale) result = "healthy";
    else if (signal.leased) result = "active-lease";
    else {
      // Never delete, release or extend the primary's lease here. tick()
      // acquires it atomically and verifies ownership again at commit.
      const ran = await supervisor.tick(now);
      if (!ran) result = "contended";
      else {
        const committed = await readSupervisor();
        result = committed?.lastWork >= now ? "takeover-verified" : "unverified";
      }
    }
  } catch {
    result = "deferred";
  }

  const failed = ["deferred", "unverified"].includes(result);
  const delay = failed ? backoff(previous) : minute;
  const update = { until: new Date(+now + delay) };
  if (failed) update.errorAt = now;
  else if (result === "healthy" || result === "takeover-verified") update.lastWork = now;
  const saved = await Lease.updateOne(
    { _id: id, token, until: { $gt: new Date() } },
    { $set: update, ...(!failed && { $unset: { errorAt: 1 } }) },
    { maxTimeMS: timeout },
  );
  if (saved.matchedCount !== 1) return null;
  return { result, ...signal, retrySeconds: delay / 1000 };
}

// Independent timer so a stalled supervisor promise cannot block checks.
function start() {
  let stopped = false, work, timer;
  function poll() {
    const began = Date.now();
    work = check()
      .then((signal) => {
        if (!signal) return;
        const log = signal.stale || signal.result === "deferred" ? console.warn : console.info;
        log("Operations supervisor watchdog", { ...signal, elapsedMs: Date.now() - began });
      })
      .catch(() => console.warn("Operations supervisor watchdog could not save a check."))
      .finally(() => {
        if (!stopped) timer = setTimeout(poll, minute).unref();
      });
  }
  timer = setTimeout(poll, 45000).unref();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await work;
  };
}

module.exports = { start, check, health, backoff };
