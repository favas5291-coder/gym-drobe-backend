"use strict";

const { isDeepStrictEqual } = require("node:util");
const { Listing } = require("../../models/PartnerImport");
const activation = require("./activation");
const { secureUrl } = require("./access");
const { authorized } = require("./storeVisibility");
const { identities } = require("./variantLedger");
const { conflictingGtin } = require("./mrpIdentity");
const staleMs = 15 * 60000;
const deniedUntilReadvertised = new Date("9999-12-31T00:00:00.000Z");

function approved(source, job) {
  return Boolean(source._id && source.platform === "shopify" && !source.credential &&
    source.dispatchConfirmed && job?.mode === "sync" && !job.remaining &&
    !job.existingOnly && !job.activeOnly && authorized(source) &&
    !activation.restriction(source, source.configurationRevision));
}
function scope(source) {
  return {
    ...activation.scope(source._id),
    "source.hydrogen": true, "source.sitemapProduct": true, "source.offerPage": true,
    "source.discontinued": { $ne: true }, "source.publicationRestricted": { $ne: true },
    "mediaHealth.broken": { $ne: true }, verificationError: { $not: { $gt: "" } },
  };
}
function productLink(url, origin) {
  try {
    return typeof url === "string" && secureUrl(url, origin) === url &&
      /^\/products\/[a-z0-9_-]+$/i.test(url.slice(origin.length));
  } catch {
    return false;
  }
}

// Plan once after the full index is known. The durable cursor preserves
// ordering through worker handoffs. Always drain the official list first.
async function plan(source, job, state) {
  if (!approved(source, job)) return;
  const rows = await Listing.find(scope(source))
    .select("canonical lastVerified publicationState linkedPageRetryAt")
    .limit(10001).maxTimeMS(3500).lean();
  if (!rows.length || rows.length > 10000) return;
  const ordered = rows.filter(r => productLink(r.canonical, source.origin))
    .sort((a, b) => Number(b.publicationState === "published") - Number(a.publicationState === "published") ||
      Number(a.lastVerified || 0) - Number(b.lastVerified || 0));
  const available = new Set(state.pages);
  const first = [];
  const rechecks = [];
  const now = Date.now();
  for (const row of ordered) {
    if (available.delete(row.canonical)) first.push(row.canonical);
    // Only recheck a few previously approved, stale Hydrogen previews
    // omitted from a *complete* map. Never synthesize new product links.
    else if (!state.skipped && rechecks.length < 3 &&
        row.publicationState === "blocked" && row.lastVerified &&
        now - row.lastVerified >= staleMs && !(row.linkedPageRetryAt > now))
      rechecks.push(row.canonical);
  }
  state.pages = first.concat([...available]);
  if (first.length && rechecks.length) state.rechecks = rechecks;
}

// The link alone is not evidence. Match both the previous full observation
// and the new page's canonical URL, product, labels, SKUs and variant IDs.
function matches(row, raw) {
  const old = row?.source;
  if (!old?.hydrogen || !raw?.hydrogen || !raw.offerProof || !raw.fulfillmentReady ||
      raw.discontinued || raw.publicationRestricted || old.discontinued ||
      old.publicationRestricted || row.discontinued || row.verificationError ||
      row.publicationState !== "blocked" || row.canonical !== raw.url ||
      old.url !== raw.url || row.externalId !== String(raw.id) ||
      String(old.id) !== row.externalId || old.brand !== raw.brand ||
      old.name !== raw.name) return false;
  if (!Array.isArray(old.variants) || !old.variants.every(v => v?.id && v.sku) ||
      !raw.variants?.length || raw.variants.length !== old.variants.length) return false;
  const previous = new Map(old.variants.map(v => [v.id, v]));
  if (previous.size !== old.variants.length ||
      !raw.variants.every(v => previous.has(v.id) && !conflictingGtin(previous.get(v.id), v)))
    return false;
  const byId = item => new Map(identities(item).map(v => [v.key, v]));
  return isDeepStrictEqual(byId(old), byId(raw));
}

async function recheck(source, job, canonical, reader) {
  if (!approved(source, job) || !productLink(canonical, source.origin))
    throw Error("Unmatched product");
  const row = await Listing.findOne({
    ...scope(source), canonical, "source.url": canonical, publicationState: "blocked",
    ...(job._id ? { lastSeen: { $ne: job._id } } : {}),
    lastVerified: { $lte: new Date(Date.now() - staleMs) },
    $or: [{ linkedPageRetryAt: null }, { linkedPageRetryAt: { $lte: new Date() } }],
  }).select("canonical externalId source publicationState lastVerified").maxTimeMS(3500).lean();
  if (!row) throw Error("Unmatched product");
  try {
    const raw = await require("./shopifyPage").readPage(source, canonical, reader);
    if (!matches(row, raw)) throw Error("Unmatched product");
    return raw;
  } catch (error) {
    // Never turn a missing, denied or changed page into a fresh stock
    // observation. A newly advertised sitemap entry is checked normally.
    const denied = error.code === "ROBOTS_DENIED" || [401, 403].includes(error.httpStatus);
    if (denied || [404, 410].includes(error.httpStatus) ||
        /^(Unmatched product|Moved product|Cannot verify)/.test(error.message)) {
      await Listing.updateOne(
        { _id: row._id, canonical, lastVerified: row.lastVerified },
        { $set: { linkedPageRetryAt: denied ? deniedUntilReadvertised : new Date(Date.now() + 86400000) } },
        { timestamps: false },
      );
    }
    throw error;
  }
}
module.exports = { plan, recheck, matches };
