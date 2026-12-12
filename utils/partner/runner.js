"use strict";
const { tick } = require("./worker");
const { reconcile } = require("./reservations");

// Mongo leases allow overlapping instances during a rolling deployment.
function startPartnerWorker() {
  let stopped = false;
  let timer;
  let pending;
  async function poll() {
    let worked = false;
    try {
      await reconcile();
      if (!stopped) worked = await tick();
    } catch {
      console.error("Partner worker unable to complete this tick.");
    }
    if (!stopped) schedule(worked ? 100 : 2000);
  }
  function schedule(delay) {
    timer = setTimeout(() => {
      pending = poll();
    }, delay);
  }
  schedule(0);
  console.info("Partner catalogue worker started");
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}
module.exports = { startPartnerWorker };
