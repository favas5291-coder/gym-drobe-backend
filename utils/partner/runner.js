"use strict";
const automation = require("../operations/automation");
const { tick } = require("./worker");
const { reconcile } = require("./reservations");
const { listen } = require("./queueWake");
const { readPage, activeReaders } = require("../operations/checkoutLoad");

// The audit reads every source document and can take significantly longer
// than an inventory page. Do not put it on the path to the first refresh.
async function auditSources(stopping) {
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
  // Aggregate non-sensitive gates only. Never log supplier IDs, pricing amounts or contact details.
  const { Audit } = require("../../models/PartnerImport");
  const gates = await Connection.find()
    .select(
      "configurationRevision feed discoveredFeed lastSuccess lastReadable catalogueCheck lastError nextRun awaitingPublication interval supplier origin platform repairEnabled dispatchConfirmed statusSales mrpRequired currency priceMode autoPublish releaseWhenReady mrpPolicy.mode mrpDraft.mode mrpDraft.check paused",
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
    if (stopping()) return;
    if (c.platform !== "shopify") {
      // Aggregate diagnostic only. No customer, site, credential or price values.
      const { Job } = require("../../models/PartnerImport");
      const recent = await Job.findOne({connection:c._id}).sort({_id:-1})
        .select("mode status active leaseUntil discovered page failed inspectedProducts observedRevision issues scanError methodA methodB recovered duplicates stage issue").lean();
      const priorConnectionError = !![c.lastError,recent?.scanError,...(recent?.issues || [])]
        .some(message=>typeof message==="string" && message.includes("Connect the brand before verifying"));
      console.info("Catalogue prerequisites", JSON.stringify({
        key:require("./discoveryReport").key(c._id), platform:c.platform || "undetected",
        entry:c.feed ? (c.feed===c.origin+"/" ? "root-feed" : c.discoveredFeed ? "advertised" : "feed") : "website",
        policyReadFailed: [recent?.scanError,c.lastError].some(t=>/Cannot confirm website crawl permission/.test(t||"")),
        policyExcluded: [recent?.scanError,c.lastError].some(t=>/robots policy excludes/.test(t||"")),
        stageCheck:c.catalogueCheck?.issue, lastReadable:c.lastReadable?.checkedAt, page:recent?.page,
        active:!!recent?.active, leased:recent?.leaseUntil>new Date(),
        configuredOrigin:!!c.origin, supplierMapped:!!c.supplier, paused:!!c.paused, revision:c.configurationRevision,
        preview:c.mrpDraft?.check, lastMode:recent?.mode, lastState:recent?.status,
        lastRevision:recent?.observedRevision, records:await Listing.countDocuments({connection:c._id}),
        priorConnectionError, stage:recent?.stage, issue:recent?.issue || require("./discoveryReport").problem(c.lastError),
        methodA:recent?.methodA, methodB:recent?.methodB, recovered:recent?.recovered, duplicates:recent?.duplicates
      }));
      if (!stopping()) if (automation.enabled(await automation.read(), "catalogue")) await require("./sourceHealth").recover(c,recent)
        .catch(()=>console.warn("Catalogue access reassessment deferred."));
      continue;
    }
    await require("./discoveryReport").report(c).catch(()=>console.warn("Discovery audit deferred."));
    const count = {
      products: 0,
      explicit: 0,
      pageOutcomes: { missing: 0, failed: 0, evidence: 0, conflict: 0, unrecorded: 0 },
      officialPages: { eligible: 0, cachedWithoutOutcome: 0, checked: 0, otherAdapter: 0, identityNeeded: 0 },
      mainHolds: {},
      variants: 0,
      verifiedVariants: 0,
      compareCandidates: 0, comparisonOnlyVariants: 0,
      incomplete: 0,
      held: 0,
      blocked: 0,
      blockedByMrp: 0,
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
      .select("source publicationState publicationHold problem verificationError product discontinued overrides.unpublish")
      .lean()
      .cursor({ batchSize: 50 })) {
      if (stopping()) return;
      const raw = item.source;
      count.products++;
      const outcome = raw?.pageMrp?.outcome;
      if (raw?.hydrogen) count.officialPages.otherAdapter++;
      else if (raw && require("./pageMrp").usable(raw, c)) {
        count.officialPages.eligible++;
        if (raw.pageMrp && !outcome) count.officialPages.cachedWithoutOutcome++;
        if (raw.pageMrp?.manufacturerChecked && raw.pageMrp?.checkedAt) count.officialPages.checked++;
      } else count.officialPages.identityNeeded++;
      count.pageOutcomes[Object.hasOwn(count.pageOutcomes, outcome) ? outcome : "unrecorded"]++;
      const code = require("../operations/departments").hold(item) || (item.publicationState === "published"
        ? "published" : "other");
      count.mainHolds[code] = (count.mainHolds[code] || 0) + 1;
      if (item.publicationHold) count.held++;
      if (item.publicationHold && !item.publicationState) count.legacyHolds++;
      if (item.publicationState === "blocked") {
        count.blocked++;
        if (item.problem === "A verified MRP is missing.") count.blockedByMrp++;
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
        // An official-page observation is scoped to the platform, origin
        // and currency. Keep upload/approval rules out of the source count.
        const result = require("./mrp").stats(raw, {
          platform: c.platform, origin: c.origin, currency: c.currency,
        });
        const prices = require("./mrp").resolve(raw, {platform:c.platform,origin:c.origin,currency:c.currency});
        count.comparisonOnlyVariants += prices.variants.filter(v=>!v.mrp && Number(v.regularPrice)>0).length;
        count.verifiedVariants += raw.variants.length - result.missing;
        if (result.verified) count.explicit++;
      } catch {
        count.incomplete++;
      }
    }
    console.info("MRP evidence check", JSON.stringify({...count,key:require("./discoveryReport").key(c._id)}));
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
}

// One poll per lane in flight. No setInterval overlap or queued backlog.
// Each job still requires the existing unique brand lease in MongoDB.
function startLane(task, idleMs, message, delay = 0) {
  let timer, pending, running = false, next = Infinity;
  let stopped = false;
  function schedule(wait) {
    const deadline = Date.now() + wait;
    if (stopped || deadline >= next) return;
    next = deadline;
    // Coalesce signals during a slow operation without overlapping a task.
    if (running) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      next = Infinity;
      running = true;
      pending = poll();
    }, wait);
  }
  async function poll() {
    let busy = false;
    try {
      busy = await task();
    } catch {
      console.warn(message);
    }
    running = false;
    const requested = next;
    next = Infinity;
    schedule(Math.min(busy ? 100 : idleMs, Math.max(0, requested - Date.now())));
  }
  schedule(delay);
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    return pending;
  };
  stop.wake = schedule;
  stop.busy = () => running;
  return stop;
}

function startPartnerWorker() {
  const { migrate, digest } = require("./inventory");
  const { pulse, overview } = require("./operators");
  const stopManual = require("./manualMonitor").start();
  const load = require("../operations/checkoutLoad");
  const client = require("mongoose").connection.getClient();
  const stopPool = client && load.watchPool(client);
  let stopped = false;
  let started = false;
  let audit;
  const lanes = [];
  let unsubscribe;

  async function consume(role) {
    try {
      const state = await automation.read();
      if (!automation.enabled(state, "catalogue")) return false;
      const worked = await tick(undefined, role, state);
      await pulse(role, worked);
      return worked;
    } catch (error) {
      await pulse(role, false, true).catch(() => {});
      throw error;
    }
  }

  // A second network reader only wakes up while another brand is busy.
  // This lets a small live feed refresh while large private sitemaps wait
  // on crawl delays. Pricing writes remain serial to bound database load.
  const inventory = () => consume("inventory");

  const bootstrap = startLane(async () => {
    if (started) return;
    await migrate();
    if (stopped) return;
    started = true;
    bootstrap();
    const primary = startLane(() => readPage(inventory), 2000, "Inventory check deferred.");
    const secondary = startLane(() => activeReaders() > 0 && readPage(inventory, true), 1500, "Inventory check deferred.", 500);
    const pricing = startLane(() => consume("pricing"), 1000, "Price and listing check deferred.");
    // When two long-running sitemap reads overlap, a third brand must
    // still be able to start its verification. This lane does no DB work
    // in the ordinary idle or single-reader case.
    const reserve = startLane(() => activeReaders() >= 2 && readPage(inventory, true), 1800, "Inventory check deferred.", 2500);
    const drafts = startLane(() => readPage(async () => {
      const state = await automation.read();
      return automation.enabled(state, "drafts") && require("./privateCatalogue").tick(undefined, state);
    }, "draft"),
      15000, "Private catalogue check deferred.", 1500);
    if (client && process.env.PARTNER_IMPORT_EMBEDDED !== "true") {
      lanes.push(startLane(load.sampleRemote, 30000, "Checkout priority sample unavailable."));
    }
    unsubscribe = listen((role, delay) => {
      if (role === "draft") return drafts.wake(delay);
      if (role === "pricing") return pricing.wake(delay);
      const available = [primary, secondary, reserve].find(lane => !lane.busy());
      (available || primary).wake(delay);
    });
    lanes.push(
      primary, secondary, reserve, pricing, drafts,
      startLane(async () => automation.enabled(await automation.read(), "outreach") && digest(), 300000, "Inventory digest unavailable."),
      startLane(async () => {
        console.info("Catalogue managers", JSON.stringify(await overview()));
      }, 300000, "Catalogue overview deferred.", 15000),
      startLane(async () => {
        if (automation.enabled(await automation.read(), "catalogue")) await require("./health").checkPhoto();
      }, 30000, "Gallery check deferred.", 5000),
    );
    audit = auditSources(() => stopped).catch(() => console.warn("Catalogue audit deferred."));
  }, 5000, "Inventory migration pending.");

  // Payment reservations cannot wait on external product pages or migration.
  const stopReservations = startLane(reconcile, 2000, "Reservation check deferred.");
  console.info("Partner catalogue worker started", "inventory + pricing");
  return async () => {
    stopped = true;
    unsubscribe?.();
    stopPool?.();
    await Promise.all([bootstrap(), stopReservations(), ...lanes.map(stop => stop()), audit, stopManual()]);
  };
}
module.exports = { startPartnerWorker };
