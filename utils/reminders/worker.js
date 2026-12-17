const Order = require("../../models/Order");
const reminders = require("./service");

// The API and a standalone worker may overlap during deploys. MongoDB's version
// fence, dispatch receipt and rolling cap arbitrate delivery across processes.
function startReminderWorker() {
  if (!reminders.enabled()) return async () => {};
  let stopped = false;
  let stream;
  let pending;
  let timer;
  async function tick() {
    try {
      if (!stream) {
        const current = Order.watch(
          [
            {
              $match: {
                operationType: { $in: ["insert", "update", "replace"] },
              },
            },
          ],
          { fullDocument: "updateLookup" },
        );
        stream = current;
        current.on("change", (event) => {
          reminders.orderPlaced(event.fullDocument).catch(() => {});
        });
        current.on("error", () => {
          if (current === stream) stream = null;
          void current.close().catch(() => {});
        });
      }
      for (let count = 0; count < 25 && !stopped; count++) {
        if (!await require("../operations/automation").maySend()) break;
        if (!(await reminders.dispatch(undefined, undefined, require("../operations/automation").maySend))) break;
      }
      if (!stopped) await reminders.reconcile();
    } catch {
      console.error("Shopping reminder check deferred");
    }
  }
  function schedule(delay) {
    timer = setTimeout(() => {
      pending = tick().finally(() => {
        if (!stopped) schedule(15000);
      });
    }, delay);
    timer.unref();
  }
  schedule(1000);
  return async function stop() {
    stopped = true;
    clearTimeout(timer);
    await pending;
    await stream?.close().catch(() => {});
  };
}
module.exports = { startReminderWorker };
