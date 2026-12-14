"use strict";
const { tick } = require("./worker");
const { reconcile } = require("./reservations");

// Mongo leases allow overlapping instances during a rolling deployment.
function startPartnerWorker() {
  const { migrate, digest } = require("./inventory");
  let migrated = false,
    checkAt = 0, nextPhoto = 0, reportAt = 0;
  let stopped = false;
  const { pulse } = require("./operators");
  const stopManual = require("./manualMonitor").start();
  // Pricing consumes pages from Mongo independently of slow supplier calls,
  // inventory reconciliation, gallery checks and daily reporting.
  let priceTimer, pricing;
  function priceLater(delay) {
    priceTimer = setTimeout(() => {
      pricing = (async () => {
        let worked = false;
        try {
          worked = await tick(undefined, "pricing");
          await pulse("pricing", worked);
        } catch {
          console.warn("Price and listing check deferred.");
          await pulse("pricing", false, true).catch(() => {});
        }
        if (!stopped) priceLater(worked ? 100 : 1000);
      })();
    }, delay);
  }
  priceLater(0);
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
          // Aggregate non-sensitive gates only. Never log supplier IDs, pricing amounts or contact details.
          const { Audit } = require("../../models/PartnerImport");
          const gates = await Connection.find()
            .select(
              "lastError nextRun awaitingPublication interval supplier origin platform repairEnabled dispatchConfirmed statusSales mrpRequired currency priceMode autoPublish releaseWhenReady mrpPolicy.mode mrpDraft.mode mrpDraft.check paused",
            )
            .lean();
          const blockers = await Listing.aggregate([
            {
              $group: {
                _id: {
                  $switch: {
                    branches: [
                      ["quantity unknown", "quantity"],
                      ["category", "category"],
                      ["MRP", "mrp"],
                      ["ambiguous", "options"],
                      ["dispatch", "dispatch"],
                      ["supplier", "supplier"],
                      ["listing", "duplicate"],
                    ].map(([regex, then]) => ({
                      case: {
                        $regexMatch: {
                          input: { $ifNull: ["$problem", ""] },
                          regex,
                          options: "i",
                        },
                      },
                      then,
                    })),
                    default: "other",
                  },
                },
                n: { $sum: 1 },
              },
            },
          ]);
          // A read-only source audit. Do not apply approvals, call suppliers or log item data.
          for (const c of gates) {
            if (c.platform !== "shopify") continue;
            await require("./discoveryReport").report(c).catch(()=>console.warn("Discovery audit deferred."));
            const count = {
              products: 0,
              explicit: 0,
              variants: 0,
              verifiedVariants: 0,
              compareCandidates: 0,
              incomplete: 0,
              held: 0,
              blocked: 0,
              protected: 0,
              excluded: 0,
              legacyHolds: 0,
              approvedWaiting: 0,
              activePolicy: c.mrpPolicy?.mode || "auto",
              preview: c.mrpDraft?.check || "none",
              autoRelease: !!(c.autoPublish && c.releaseWhenReady),
              paused: !!c.paused,
            };
            for await (const item of Listing.find({ connection: c._id })
              .select("source publicationState publicationHold")
              .lean()
              .cursor({ batchSize: 50 })) {
              const raw = item.source;
              count.products++;
              if (item.publicationHold) count.held++;
              if (item.publicationHold && !item.publicationState) count.legacyHolds++;
              if (item.publicationState === "blocked") {
                count.blocked++;
                if (count.autoRelease) count.approvedWaiting++;
              }
              if (item.publicationState === "protected") count.protected++;
              if (item.publicationState === "excluded") count.excluded++;
              if (!raw?.variants?.length) {
                count.incomplete++;
                continue;
              }
              count.variants += raw.variants.length;
              if (raw.variants.every((v) => Number(v?.regularPrice) > 0))
                count.compareCandidates++;
              try {
                const result = require("./mrp").stats(raw, {});
                count.verifiedVariants += raw.variants.length - result.missing;
                if (result.verified) count.explicit++;
              } catch {
                count.incomplete++;
              }
            }
            console.info("MRP evidence check", JSON.stringify(count));
          }
          const flags = await Promise.all(
            gates.map(async (c) => ({
              key: require("./discoveryReport").key(c._id),
              platform: c.platform,
              orderAdapter: !!require("../purchasing/adapter").adapter(c),
              repair: !!c.repairEnabled,
              dispatch: !!c.dispatchConfirmed,
              oneUnit: !!c.statusSales,
              requiresMRP: !!c.mrpRequired,
              inr: c.currency === "INR",
              pricing: c.priceMode || "percentage",
              auto: !!c.autoPublish,
              supplierReady: !!(await require("./worker").readySupplier(
                c.supplier,
              )),
            })),
          );
          console.info(
            "Publication checks",
            JSON.stringify({
              health: await require("./health").health(),
              flags,
              blockers,
              approvals: await Audit.countDocuments({ type: "repair" }),
            }),
          );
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
      if (!stopped) worked = await tick(undefined, "inventory");
      await pulse("inventory", worked);
      if (!stopped && !worked && Date.now() >= reportAt) {
        reportAt = Date.now() + 300000;
        await require("./operators").overview().then(result => console.info("Catalogue managers", JSON.stringify(result)))
          .catch(() => console.warn("Catalogue overview deferred."));
      }
      if (!stopped && !worked && Date.now() >= nextPhoto) {
        nextPhoto = Date.now() + 30000;
        await require("./health").checkPhoto().catch(()=>console.warn("Gallery check deferred."));
      }
    } catch {
      console.error("Partner worker unable to complete this tick.");
      await pulse("inventory", false, true).catch(() => {});
    }
    if (!stopped) schedule(worked ? 100 : 2000);
  }
  function schedule(delay) {
    timer = setTimeout(() => {
      pending = poll();
    }, delay);
  }
  schedule(0);
  console.info("Partner catalogue worker started", "inventory + pricing");
  return async () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(priceTimer);
    await Promise.all([pending, pricing, stopManual()]);
  };
}
module.exports = { startPartnerWorker };
