"use strict";
const { tick } = require("./worker");
const { reconcile } = require("./reservations");

// Mongo leases allow overlapping instances during a rolling deployment.
function startPartnerWorker() {
  const { migrate, digest } = require("./inventory");
  let migrated = false,
    checkAt = 0;
  let stopped = false;
  let timer;
  let pending;
  async function poll() {
    let worked = false;
    try {
      if (!migrated) {
        try {
          await migrate();
          const { Connection, Listing } = require("../../models/PartnerImport");
          const next = await Connection.findOne({
            syncStock: true,
            paused: { $ne: true },
            nextRun: { $type: "date" },
          })
            .sort({ nextRun: 1 })
            .select("nextRun")
            .lean();
          console.info(
            "Inventory scheduler ready",
            JSON.stringify({
              ...(await require("./inventory").summary()),
              pricingReview: await Listing.countDocuments({
                $or: [
                  { problem: { $gt: "" } },
                  { verificationError: { $gt: "" } },
                ],
              }),
              linkedProducts: await Listing.countDocuments({
                product: { $type: "objectId" },
              }),
              next: next?.nextRun || null,
              emailConfigured: Boolean(process.env.INVENTORY_REPORT_EMAIL),
            }),
          );
          migrated = true;
        } catch {
          console.error("Inventory migration pending.");
        }
      }
      if (Date.now() >= checkAt) {
        checkAt = Date.now() + 300000;
        await digest().catch(() =>
          console.error("Inventory digest unavailable."),
        );
      }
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
