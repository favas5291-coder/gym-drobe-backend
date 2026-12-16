"use strict";

const { createHash } = require("node:crypto");
const { Task, Event } = require("../../models/DepartmentCase");
const { Connection, Listing, Job, Audit } = require("../../models/PartnerImport");
const { Lease } = require("../../models/Operations");
const Product = require("../../models/Product");
const { getVariantStock } = require("../orderInventory");
const { getDiscountedPrice } = require("../orderPricing");
const { loadCheckoutReview } = require("../checkoutReview");
const { corroborated } = require("../partner/pageMrp");
const { activeJobs, delayReason } = require("../partner/refreshHealth");
const { team, ids, catalogue, leads, hold, transition } = require("./departments");
const minute = 60000, maxTimeMS = 5000;
const hash = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const safeName = c => [c.brand, c.name].find(v =>
  typeof v === "string" && /^[\p{L}\p{M}0-9_.&' ()+-]{1,100}$/u.test(v)) ||
  "Brand " + String(c._id).slice(-6);

// Advisory tickets only. Browser timings never drive automatic retries,
// change listing state or send external messages.
const fieldId = row => "vitals:" + row.device + ":" + row.metric;

function signals(groups, responsibilities, now) {
  const work = new Map();
  for (const trend of groups.services?.speed?.fieldTrends || []) {
    if (!trend.over) continue;
    const id = fieldId(trend);
    work.set(id, { _id:id, code:"vitals", role:"speed", tool:"health", impact:1,
      reason:trend.device + " " + trend.metric + " over target in two 15-minute windows. " +
        "p75 " + trend.previousP75 + " then " + trend.p75 + " across " +
        trend.previousSamples + " and " + trend.samples + " samples.",
      action:"Check the latest release and repeat the affected journey under controlled conditions.",
      observedAt:now, signature:hash([id]) });
  }
  for (const [code, role] of Object.entries(leads)) {
    const count = groups[code]?.length;
    if (!count) continue;
    const [reason, action, tool] = responsibilities[code];
    if (code === "workers" && Array.isArray(groups.workers)) {
      for (const failed of new Set(groups.workers)) {
        const department = failed === "fulfilment" ? "purchasing" : ids.includes(failed) ? failed : role;
        const id = code + ":" + department;
        work.set(id, { _id: id, code, role: department, reason, action, tool, impact: 1,
          observedAt: now, signature: hash([id]) });
      }
      continue;
    }
    if (code === "quality" && groups.checkoutDefects) {
      const [head, reason, action, tool] = catalogue.checkout;
      work.set("checkout", { _id: "checkout", code: "checkout", role: head, reason, action, tool, impact: count,
        observedAt: groups.qualityCheckedAt, signature: hash([code, count]) });
      continue;
    }
    work.set(code, { _id: code, code, role, reason, action, tool, impact: count,
      observedAt: now, signature: hash([code, count]) });
  }
  return work;
}

function overdue(source, now) {
  if (!source.interval || source.paused) return false;
  const limit = (source.interval + 2) * minute;
  return (source.nextRun && now - source.nextRun > 2 * minute) ||
    (source.syncStock && now - (source.lastStockSync || source.createdAt) > limit) ||
    (source.syncPrice && now - (source.lastPriceSync || source.createdAt) > limit);
}

// Use the source's observation time. A supervisor reading yesterday's
// record twice is not evidence of a second successful supplier check.
function mrpObservation(page, now) {
  if (!["missing", "evidence", "conflict"].includes(page?.outcome) ||
      !Number.isSafeInteger(page.checkedAt) || page.checkedAt <= 0 ||
      page.checkedAt > +now ||
      (page.attemptedAt != null && (!Number.isSafeInteger(page.attemptedAt) ||
        page.attemptedAt <= 0 || page.attemptedAt > page.checkedAt)) ||
      (page.expires != null && (!Number.isSafeInteger(page.expires) ||
        page.expires <= +now || page.expires - page.checkedAt > 86400000))) return null;
  return new Date(page.checkedAt);
}

// A complete negative result can request help immediately. It cannot
// supply an MRP, release a listing, or change the supplier's policy.
function completeMissingPage(row, source, now) {
  const raw = row.source, page = raw?.pageMrp;
  const applied = row.applied?.coverage?.evidence;
  if (!source.mrpRequired || source.paused || source.pendingSync ||
      row.mrpMissing !== true || row.publicationState !== "blocked" ||
      row.verificationError || !Array.isArray(applied) || applied.length ||
      page?.outcome !== "missing" || page.manufacturerChecked !== true ||
      page.version !== 2 || !mrpObservation(page, now) ||
      page.attemptedAt !== page.checkedAt || page.retryAfter != null ||
      typeof page.disclosureKey !== "string" || !page.disclosureKey ||
      !Array.isArray(page.values) || page.values.length ||
      !Array.isArray(page.conflicts) || page.conflicts.length ||
      !Array.isArray(raw.variants) || !Array.isArray(page.matches) ||
      raw.variants.length !== page.matches.length) return false;
  try {
    // Reuse the checkout identity and price binding for every option.
    return corroborated(raw, source, +now);
  } catch {
    return false;
  }
}

async function readCatalogue(work, now) {
  const sources = await Connection.find().select(
    "brand name createdAt syncPrice syncStock interval paused lastSuccess lastStockSync lastPriceSync nextRun repairEnabled failures lastError " +
    "origin platform currency mrpRequired pendingSync awaitingPublication"
  ).maxTimeMS(maxTimeMS).lean();
  const connections = new Map(sources.map(c => [String(c._id), c]));
  function issue(code, source) {
    const connection = String(source._id), id = code + ":" + connection;
    const [role, reason, action, tool] = catalogue[code];
    if (!work.has(id)) work.set(id, { _id: id, code, role, reason, action, tool,
      brand: safeName(source), connection, impact: 0, listings: [], observedAt: null,
      parts: [] });
    return work.get(id);
  }
  const late = sources.filter(source => overdue(source, now));
  const jobs = late.length ? await activeJobs() : null;
  for (const source of late) {
    const row = issue("delayed", source);
    row.impact = 1;
    row.observedAt = source.lastSuccess;
    const job = jobs.get(String(source._id));
    const reason = delayReason(source, job, true, now);
    // Stable guidance avoids a new incident event on every page.
    row.action = {
      scanning: "Recent pages received. Allow the scan to finish and verify the next complete refresh.",
      retrying: "Check the outcome of the scheduled retry before restarting this scan.",
      failed: "Review the connection error and the next permitted retry.",
      scheduled: "Publication review is pending. Check the next scheduled refresh.",
      stalled: "Inspect the stalled job and verify automatic recovery from its existing checkpoint.",
    }[reason] || row.action;
    // Skip redundant recovery reads for occupied schedules. restore() still
    // checks for newly started jobs inside the transaction before any write.
    source.activeScan = !!job;
  }
  const interrupted = new Set();
  const rows = Listing.find({
    discontinued: { $ne: true }, "overrides.unpublish": { $ne: true },
    $or: [{ publicationState: { $in: ["blocked", "approval"] } }, { mrpMissing: true },
      { verificationError: { $gt: "" } }, { problem: { $gt: "" } }],
  }).select("connection problem publicationState mrpMissing lastVerified product verificationError " +
    "source.pageMrp source.id source.description source.inventoryUrl source.url source.currency " +
    "source.variants.id source.variants.sku source.variants.size source.variants.color source.variants.sourcePrice " +
    "applied.coverage.evidence")
    .sort({ _id: 1 }).maxTimeMS(12000).lean().cursor({ batchSize: 250 });
  for await (const row of rows) {
    const source = connections.get(String(row.connection));
    const code = hold(row);
    if (!source || !code) continue;
    // A failed check may have moved another missing listing to the source
    // or conflict team. Do not claim that the brand scan is complete.
    if (row.mrpMissing && (code === "source" || code === "conflict"))
      interrupted.add(String(row.connection));
    const group = issue(code, source);
    group.listings.push(String(row._id));
    group.impact++;
    const page = row.source?.pageMrp;
    const at = code === "mrp" ? mrpObservation(page, now) : row.lastVerified;
    // A group completes its next pass only when its oldest page has advanced.
    if (at && at <= now && (!group.observedAt || at < group.observedAt)) group.observedAt = at;
    if (code === "mrp" && (!at || at > now)) group.incomplete = true;
    if (code === "mrp") {
      group.completeMissing = group.completeMissing !== false && completeMissingPage(row, source, now);
      const variants = Array.isArray(row.source?.variants) ? row.source.variants.map(v => v?.id) : [];
      group.parts.push(hash([row._id, variants, page?.values]));
    }
  }
  for (const row of work.values()) {
    if (!row.connection) continue;
    // Re-baseline legacy MRP counters once, since they included general price syncs.
    row.signature = row.code === "mrp" ? hash(["page-v1", row.listings, row.parts]) :
      hash([row.listings, row.parts]);
    if (row.incomplete || (row.code === "mrp" && interrupted.has(row.connection))) {
      row.observedAt = null;
      row.action = "Official page verification is incomplete. Review source coverage and retry permitted checks.";
    }
    delete row.incomplete;
    delete row.parts;
  }
  return connections;
}

// Recover a genuinely lost scheduler pointer, never advance a future due
// time or overlap an active reader. The normal worker still revalidates
// permissions, source identity, inventory, ceilings and publication policy.
async function restore(source, now, session) {
  if (!source?.repairEnabled || source.activeScan || !source.lastSuccess || source.nextRun || source.paused ||
      source.failures !== 0 || source.lastError || !source.interval ||
      now - source.lastSuccess < (source.interval + 2) * minute ||
      process.env.GYMDROBE_SUPERVISOR_REPAIR === "false") return false;
  const connection = source._id;
  if (await Job.exists({ connection, active: true }).session(session).maxTimeMS(maxTimeMS)) return false;
  const type = "sync-wake-restored";
  if (await Audit.exists({ type, connection, createdAt: { $gte: source.lastSuccess } })
    .session(session).maxTimeMS(maxTimeMS)) return false;
  const write = await Connection.updateOne({
    _id: connection, lastSuccess: source.lastSuccess, interval: source.interval,
    paused: { $ne: true }, repairEnabled: true, nextRun: null, failures: 0,
    lastError: { $in: ["", null] },
  }, { $set: { nextRun: now } }, { session, maxTimeMS });
  if (!write.modifiedCount) return false;
  await Audit.create([{ connection, type,
    message: "Restored an overdue source schedule. Awaiting worker verification." }], { session });
  return true;
}

// Independent verification uses the production quote loader. It never
// reserves inventory, creates a payment, or sends a buyer's address.
async function verifyListing(id, quote = loadCheckoutReview) {
  const listing = await Listing.findById(id).select("product publicationState verificationError problem discontinued overrides.unpublish")
    .maxTimeMS(maxTimeMS).lean();
  if (!listing?.product || listing.publicationState !== "published" || listing.verificationError ||
      listing.problem || listing.discontinued || listing.overrides?.unpublish) return false;
  const item = await Product.findOne({ _id: listing.product, partnerListing: listing._id,
    isActive: true, catalogueOnly: { $ne: true }, partnerArchived: { $ne: true } })
    .select("price discount variantPrices availabilityOptions sizes colors variants stock").maxTimeMS(maxTimeMS).lean();
  const option = item?.variantPrices?.find(v => getVariantStock(item, v.size, v.color) > 0);
  if (!option) return false;
  const price = getDiscountedPrice(item, option.size, option.color);
  const { quote: q } = await quote({ items: [{ id: String(item._id), quantity: 1,
    selectedColor: option.color || "", selectedSize: option.size || "" }],
    deliveryMethod: "standard", paymentMethod: "razorpay", pincode: "673001" });
  const line = q.items?.[0];
  return q.inventoryReserved === false && q.deliveryReview?.available === true && q.deliveryReview.ready === true &&
    q.deliveryReview.pincode === "673001" &&
    q.pricing?.currency === "INR" && q.pricing.finalTotal > 0 && price > 0 &&
    q.items?.length === 1 && line.price === price && line.quantity === 1 &&
    String(line.product) === String(item._id) &&
    (line.selectedSize || "") === (option.size || "") &&
    (line.selectedColor || "") === (option.color || "");
}

// Read and check outside the transaction. The supervisor token fences the
// eventual commit. A failed query must never be interpreted as an empty queue.
async function plan(groups, responsibilities, now, verify = verifyListing) {
  const signalsNow = signals(groups, responsibilities, now);
  const connections = await readCatalogue(signalsNow, now);
  const old = await Task.find({ $or: [
    { state: { $ne: "resolved" } }, { _id: { $in: [...signalsNow.keys()] } },
  ] }).sort({ updatedAt: 1, _id: 1 }).maxTimeMS(maxTimeMS).lean();
  const before = new Map(old.map(c => [c._id, c]));
  const keys = new Set([...before.keys(), ...signalsNow.keys()]);
  const updates = [];
  let budget = 3;
  const cutoff = Date.now() + 15000;
  for (const id of keys) {
    const prior = before.get(id), current = signalsNow.get(id);
    const key = current || prior;
    const source = connections.get(key.connection);
    const members = new Set(current?.listings || []);
    // Accumulate every listing which left this hold, even on a partial
    // recovery. A different hold, owner pause or sold-out SKU cannot pass.
    const pending = [...new Set([...(prior?.pending || []), ...(prior?.listings || [])])]
      .filter(x => !members.has(x));
    let attempts = 0;
    const eligible = pending.length && source && !source.paused &&
      (!prior?.nextTry || +prior.nextTry <= +now);
    if (eligible && groups.paymentsHealthy === true && budget > 0) {
      const limit = Math.min(pending.length, budget);
      for (let i = 0; i < limit && Date.now() < cutoff; i++) {
        const listing = pending.shift();
        budget--;
        attempts++;
        if (!await verify(listing).catch(() => false)) pending.push(listing);
      }
    }
    // Two independent clean observations are required for operational
    // incidents. Missing/disconnected catalogue sources stay under review.
    let verified = !current && prior?.state === "verifying" && !pending.length;
    if (key.connection && (!source || source.paused)) verified = false;
    if (key.code === "delayed" && !(source?.lastSuccess > prior?.lastSeen)) verified = false;
    if (key.connection && key.code !== "delayed" && groups.paymentsHealthy !== true) verified = false;
    if (["checkout", "quality"].includes(key.code) &&
        (!(groups.qualityCheckedAt > prior?.lastSeen) || groups.checkoutDefects !== 0)) verified = false;
    if (key.code === "payments" && !groups.paymentsHealthy) verified = false;
    // Quiet periods are inconclusive. Require two fresh, populated windows
    // under target after the last observation that raised this case.
    if (key.code === "vitals" && !groups.services?.speed?.fieldTrends?.some(trend =>
      fieldId(trend) === id && !trend.over && trend.since > prior?.lastSeen)) verified = false;
    if (["communications", "founder", "speed"].includes(key.code)) {
      // Require newly completed work after the first clean observation.
      const service = groups.services?.[key.code];
      if (!service?.healthy || !(service.lastWork > prior?.updatedAt)) verified = false;
    }
    const row = transition(prior, current, now, verified);
    row.listings = [...members];
    row.pending = pending;
    row.attempts += attempts;
    if (attempts || !pending.length) {
      const failed = pending.length && attempts && pending.length >= (prior?.pending?.length || 0) && !current;
      row.retries = failed ? Math.min(5, (prior?.retries || 0) + 1) : 0;
      row.nextTry = pending.length ? new Date(+now + (2 ** row.retries) * 3 * minute) : null;
    } else {
      row.retries = prior?.retries || 0;
      row.nextTry = prior?.nextTry || null;
    }
    updates.push({ prior, row, source });
  }
  return updates;
}

async function persist(updates, now, session) {
  const writes = [], events = [];
  let wakes = 0;
  for (const { prior, row, source } of updates) {
    const next = { ...row };
    if (row.code === "delayed" && row.state !== "verifying" && row.state !== "resolved" &&
        wakes < 3 && await restore(source, now, session)) {
      next.attempts++;
      wakes++;
    }
    next.lastAttempt = next.attempts > (prior?.attempts || 0) ? now :
      next.attempts ? prior?.lastAttempt || null : null;
    writes.push({ replaceOne: { filter: { _id: next._id }, replacement: next, upsert: true } });
    // Retry counters are visible on the case. Repeating the same failed
    // check alone should not send another message about the same incident.
    if (!prior || prior.state !== next.state || prior.owner !== next.owner ||
        prior.impact !== next.impact || prior.signature !== next.signature ||
        prior.escalated !== next.escalated || prior.action !== next.action) {
      events.push({ caseId: next._id, at: now, role: next.role, owner: next.owner,
        state: next.state, impact: next.impact, escalated: next.escalated && !prior?.escalated,
        opened: !prior, reopened: next.reopens > (prior?.reopens || 0), verified: next.state === "resolved" });
    }
  }
  if (writes.length) await Task.bulkWrite(writes, { session, ordered: true });
  if (events.length) await Event.insertMany(events, { session, ordered: true });
  await Lease.updateOne({ _id: "department-dispatch" }, { $set: { lastWork: now } },
    { upsert: true, session, maxTimeMS });
  const waiting = updates.filter(u => u.row.code === "mrp" && u.row.state !== "resolved" && u.row.listings.length);
  return { mrpBrands: waiting.length, mrpProducts: waiting.reduce((n, u) => n + u.row.listings.length, 0),
    assigned: updates.filter(u => u.row.state !== "resolved").length,
    overdue: updates.filter(u => u.row.state !== "resolved" && u.row.dueAt <= now).length,
    evidence: updates.filter(u => u.row.state === "evidence").length,
    restoredSchedules: wakes, verified: events.filter(e => e.verified).length,
    reopened: events.filter(e => e.reopened).length };
}

function present(row) {
  const { _id: id, role, owner, state, brand, connection, reason, impact, openedAt,
    lastSeen, dueAt, attempts, checks, reopens, escalated, tool, verifiedAt } = row;
  const action = state === "verifying" && row.code === "vitals" ?
    "Awaiting two fresh 15-minute windows within target, with at least 20 samples in each."
    : state === "verifying" ? "Verify the affected records again before closing."
    : state === "evidence" ? "Download the missing variants and match them to one official India MRP list by SKU or variant ID."
    : state === "resolved" ? "Independent check completed." : row.action;
  return { id, ...team(role), owner, state, brand, connection, reason, action, impact,
    openedAt, lastSeen, dueAt, attempts, checks, reopens, escalated, tool, verifiedAt,
    observedAt: row.observedAt, lastAttempt: row.lastAttempt, nextTry: row.nextTry };
}

function departmentHead(id, signal, assigned, resolved, events, now) {
  const durations = resolved.filter(row => row.openedAt && row.verifiedAt <= now && row.openedAt <= row.verifiedAt)
    .map(row => row.verifiedAt - row.openedAt);
  const first = assigned[0];
  return {
    id, ...team(id), status: signal?.status || "No recent signal",
    heartbeat: signal?.heartbeat || null, validUntil: signal?.validUntil || null,
    lastWork: signal?.lastWork || null, cadence: signal?.cadence, detail: signal?.detail,
    open: assigned.length, overdue: assigned.filter(t => t.dueAt <= now).length,
    opened24h: events.filter(e => e.opened).length,
    reopened24h: events.filter(e => e.reopened).length,
    verified24h: events.filter(e => e.verified).length,
    attempts: assigned.reduce((sum, t) => sum + (t.attempts || 0), 0),
    // Reopened incidents have a different opening time. Never pair an old
    // resolution event with a new opening or treat it as a zero-duration fix.
    timedCases: durations.length,
    meanResolutionMs: durations.length ?
      Math.round(durations.reduce((sum, duration) => sum + duration, 0) / durations.length) : null,
    priority: first && { owner: first.owner, reason: first.reason, brand: first.brand },
    action: first ? present(first).action : signal?.action,
  };
}

async function summary(now, roles = []) {
  const since = new Date(+now - 1440 * minute);
  const [latest, tasks, events] = await Promise.all([
    Lease.findById("department-dispatch").select("lastWork").maxTimeMS(maxTimeMS).lean(),
    Task.find({ $or: [{ state: { $ne: "resolved" } }, { verifiedAt: { $gte: since } }] })
      .select("-listings -pending -signature").sort({ escalated: -1, dueAt: 1 }).maxTimeMS(maxTimeMS).lean(),
    Event.find({ at: { $gte: since, $lte: now }, $or: [{ verified: true }, { reopened: true }, { opened: true }] })
      .select("verified reopened opened role").maxTimeMS(maxTimeMS).lean(),
  ]);
  const asOf = latest?.lastWork || null;
  const open = tasks.filter(t => t.state !== "resolved");
  const stale = !asOf || asOf > now || now - asOf >= 6 * minute;
  const heads = ids.map(id => {
    const assigned = open.filter(t => t.role === id);
    // Only a committed dispatcher pass proves that the activation lead ran.
    const signal = id === "activation" ? {
      status: stale ? "No recent signal" : assigned.length ? "Needs review" : "Active",
      heartbeat: asOf, validUntil: asOf && new Date(+asOf + 6 * minute),
      cadence: "Every 3 minutes", detail: "Reviews restrictions and checks recovered products at checkout.",
      lastWork: asOf, action: "Monitor eligibility and independently verify recovered listings.",
    } : roles.find(r => r.id === (id === "checkout" ? "quality" : id));
    return departmentHead(id, signal, assigned,
      tasks.filter(t => t.role === id && t.state === "resolved"),
      events.filter(e => e.role === id), now);
  });
  return { asOf, stale, heads,
    cases: tasks.map(present), open: open.length,
    overdue: open.filter(t => t.dueAt <= now).length,
    verified24h: events.filter(e => e.verified).length,
    reopened24h: events.filter(e => e.reopened).length };
}

async function metrics(range) {
  const count = key => ({ $sum: { $cond: ["$" + key, 1, 0] } });
  const [row] = await Event.aggregate([
    { $match: { at: range } },
    { $group: { _id: null, caseOpened: count("opened"), caseVerified: count("verified"),
      caseReopened: count("reopened"), caseEscalated: count("escalated") } },
    { $project: { _id: 0 } },
  ]).option({ maxTimeMS });
  return row || { caseOpened: 0, caseVerified: 0, caseReopened: 0, caseEscalated: 0 };
}

module.exports = { plan, persist, summary, metrics, restore, verifyListing, signals, overdue, mrpObservation, completeMissingPage };
