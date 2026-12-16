"use strict";

// Supervision never invents a successful send, releases a lease or contacts a
// customer. Each retry uses the original worker with its own lock and outbox.
const minute = 60000;
const ids = ["communications", "founder", "speed"];
const valid = (at, now) => at && Number.isFinite(+at) && +at <= +now;
const late = (at, now) => !valid(at, now) || now - at >= 5 * minute;

// Names here identify fixed groups of successful service requests only.
// Never log a request path, product, search term or customer identifier.
function speedDetail(speed) {
  const summary = speed.failing + " failing checks · " + speed.missed +
    " overdue · " + (speed.slowApis || 0) + " slow APIs";
  const groups = (speed.slowGroups || []).filter(row =>
    ["Product","Search","Catalogue","Quote"].includes(row.name) &&
    [row.samples,row.p75,row.target].every(Number.isFinite) &&
    row.samples >= 20 && row.p75 > row.target).slice(0,4);
  if (!groups.length) return summary;
  return summary + " · 15 min p75 · " + groups.map(row => row.name + " " +
    Math.round(row.p75) + " ms vs " + row.target + " ms target (" + row.samples +
    " requests)").join(" · ");
}

function assess(now, leases, delivery, speed, uptime = process.uptime()) {
  const services = {};
  for (const id of ids) {
    const lease = leases?.find(r => r._id === id);
    const heartbeat = id === "speed" ? speed?.lastCheckAt : lease?.heartbeat;
    const lastWork = id === "speed" ? speed?.lastCheckAt : lease?.lastWork;
    const unknown = !leases || (id === "communications" && !delivery) || (id === "speed" && !speed);
    const stale = !unknown && (id === "speed" ? speed.status === "stale" :
      late(heartbeat, now) || late(lastWork, now));
    const recentError = !!(lease?.errorAt && (!lastWork || lease.errorAt > lastWork));
    const failing = id === "speed" ? (speed?.failing || 0) + (speed?.missed || 0) + (speed?.slowApis || 0)
      : id === "communications" ? delivery?.failed || 0 : 0;
    const warming = !lastWork && uptime < 300;
    const starting = warming || (id === "speed" && speed?.status === "starting");
    const alert = unknown || recentError || !!failing || (id === "speed" && speed?.status === "degraded")
      || (!warming && (stale || (starting && uptime >= 300)));
    const healthy = !!(!alert && !starting && !late(lastWork, now));
    services[id] = {
      heartbeat, lastWork, healthy, alert,
      ...(id === "speed" && {fieldTrends:speed?.fieldTrends || []}),
      status: unknown ? "No recent signal" : recentError ? "Retrying" :
        (stale && !warming) ? "Delayed" : alert ? "Needs review" : healthy ? "Monitoring" : "Checking",
      retry: !!(stale && !warming && !(lease?.until > now)),
      count: alert ? Math.max(failing, 1) : 0,
      detail: unknown ? "Check data could not be loaded." :
        id === "communications" ? delivery.pending + " queued · " + delivery.failed + " failed · push " +
          (delivery.pushReady ? "configured" : "not configured") :
        id === "speed" ? speedDetail(speed) :
          "Checks business events, incidents and scheduled reports.",
    };
  }
  return services;
}

async function read(now = new Date()) {
  const { Lease } = require("../../models/Operations");
  const [leases, delivery, speed] = await Promise.all([
    Lease.find({ _id: { $in: ids } }).select("_id heartbeat lastWork errorAt until")
      .maxTimeMS(2500).lean().catch(() => null),
    require("../communications/worker").health().catch(() => null),
    require("./performance").health(now).catch(() => null),
  ]);
  return assess(now, leases, delivery, speed);
}

const run = {
  communications: () => require("../communications/worker").tick(),
  founder: () => require("./founder").tick(),
  speed: () => require("./performance").tick(),
};

async function recover(services, tasks = run) {
  const need = ids.filter(id => services[id]?.retry);
  const results = await Promise.allSettled(need.map(async id => tasks[id]()));
  return need.map((id, i) => ({ id, deferred: results[i].status === "rejected" }));
}

function start() {
  let stopped = false, pending, timer;
  function schedule() {
    if (!stopped) timer = setTimeout(poll, 3 * minute).unref();
  }
  function poll() {
    pending = read().then(async services => {
      // Quiet on healthy runs except for a single redacted health record.
      console.info("Communication and speed checks", Object.fromEntries(
        ids.map(id => [id, services[id].status])));
      if (services.speed.alert) console.info("Performance monitor review", services.speed.detail);
      for (const attempt of await recover(services))
        console.info("Standby check", attempt);
    }).catch(() => console.warn("Standby checks deferred.")).finally(schedule);
  }
  timer = setTimeout(poll, 90000).unref();
  return async () => { stopped = true; clearTimeout(timer); await pending; };
}
module.exports = { assess, read, recover, start, ids };
