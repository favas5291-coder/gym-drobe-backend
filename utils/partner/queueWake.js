"use strict";

// The persisted queue and lease decide who may work. These process-local
// signals only shorten the wait until the next database poll. A different
// instance, missed signal or restart still works via the ordinary poll.
const listeners = new Set();
function listen(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function wake(role, delay = 0) {
  if (delay > 0) {
    // A normal poll just before the external page becomes due must not
    // swallow its wake-up. The lease still enforces the persisted due time.
    if (listeners.size) setTimeout(() => wake(role), delay).unref?.();
    return;
  }
  for (const fn of listeners) fn(role, delay);
}
module.exports = { listen, wake };
