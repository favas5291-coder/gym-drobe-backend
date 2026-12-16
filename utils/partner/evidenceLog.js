"use strict";
const mrp = require("./mrp");
const page = require("./pageMrp");
const { canonicalUrl } = require("./identity");
const { hundredths } = require("./pricing");
const { plain } = require("./product");

const date = (time) =>
  Number(time) > 0 && Number.isFinite(+new Date(Number(time)))
    ? new Date(Number(time)).toISOString()
    : null;
const text = value => ["number", "string"].includes(typeof value)
  ? plain(value) : "";
const id = (value, kind, source) => {
  if ((!Number.isSafeInteger(value) && typeof value !== "string") ||
      String(value).length > 512) return null;
  const key = mrp.shopifyId(value, kind, source.platform);
  return /^[\w.-]+$/.test(key) ? key : null;
};

// An authorized supplier feed can declare INR on the product instead of
// the connection. Never inherit a currency from another row or from a price.
function hasINR(source, raw) {
  if (source.currency === "INR") return true;
  if (source.platform !== "feed" || source.currency || raw.currency !== "INR") return false;
  return [raw, ...(Array.isArray(raw.variants) ? raw.variants : [])].every(item =>
    item && [item.currency, item.currencyCode, item.currency_code, item.priceCurrency, item.price_currency]
      .every(value => value == null || value === "INR"));
}

// Recompute from the persisted listing and active policy only. Do not persist
// this projection or let a preview, a supplier URL or policy notes escape.
function report(row, source, now = Date.now()) {
  const raw = row.source || {};
  const policy = source.mrpPolicy;
  const productId = id(raw.id, "Product", source);
  const variants = Array.isArray(raw.variants) ? raw.variants : [raw];
  let resolved, exempt, stamp;
  try {
    if (!hasINR(source, raw) || row.verificationError ||
        (row.externalId && raw.id != null && row.externalId !== String(raw.id)) ||
        (row.canonical && row.canonical !== canonicalUrl(raw.url, source.origin)))
      throw Error("Review product identity or currency.");
    const ids = new Set();
    for (const option of variants) {
      if (option === raw || option.id == null) continue;
      const key = mrp.shopifyId(option.id, "ProductVariant", source.platform);
      if (!key.trim() || ids.has(key)) throw Error("Ambiguous variant ID.");
      ids.add(key);
    }
    if (raw.pageMrp && page.usable(raw, source) &&
        canonicalUrl(raw.url, source.origin) === raw.url &&
        page.matchesFingerprint(raw, raw.pageMrp.key))
      stamp = raw.pageMrp;
    exempt = mrp.exempt(source, raw, now);
    const result = mrp.resolve(raw, source, now);
    resolved = result.variants || [result];
  } catch {
    // A mismatched option or invalid record must never look verified.
    resolved = null;
  }
  const options = variants.map((v, i) => {
    const variantId = v === raw ? null : id(v?.id, "ProductVariant", source);
    const item = resolved?.[i];
    const conflict = stamp?.conflicts?.includes(String(v?.id));
    const record = {
      productId, variantId, sku: text(v?.sku), color: text(v?.color), size: text(v?.size),
      verifiedMRPPaise: null, evidenceType: null, evidenceURL: null,
      evidenceReference: null, verifiedAt: null, expiresAt: null,
      verificationStatus: conflict ? "conflict" : "review",
      lastCheckedAt: date(stamp?.attemptedAt ?? stamp?.checkedAt),
    };
    if (!item || conflict) return record;
    const method = item.mrp ? item.mrpMethod : null;
    if (!method && !exempt) {
      if (stamp?.outcome === "failed") record.verificationStatus = "check failed";
      else if (stamp?.expires <= now && stamp.values?.some(([key]) => key === variantId)) {
        record.verificationStatus = "expired";
        record.expiresAt = date(stamp.expires);
      } else record.verificationStatus = "missing";
      return record;
    }
    if (method === "Official variant page") {
      if (!stamp || !variantId) return record;
      // usable() enforces an exact, same-origin public Shopify product path
      // without credentials, fragments or query strings. Add the matched ID.
      record.evidenceURL = raw.url + "?variant=" + variantId;
      record.evidenceReference = stamp.key;
      record.verifiedAt = date(stamp.checkedAt);
      record.expiresAt = date(stamp.expires);
    } else if (method === "Supplier feed" || method === "Confirmed compare-at" || !method) {
      record.evidenceReference = typeof policy.id === "string" &&
        /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(policy.id)
        ? policy.id : null;
      record.expiresAt = date(policy.until);
      if (method === "Supplier feed") {
        record.verifiedAt = record.lastCheckedAt = date(source.mrpCheckedAt);
        const ttl = Math.max((source.interval || 1440) * 2, 15) * 60000;
        if (record.verifiedAt)
          record.expiresAt = date(Math.min(policy.until, Number(source.mrpCheckedAt) + ttl));
      } else {
        record.lastCheckedAt = method ? date(row.lastVerified) : null;
        record.verifiedAt = date(policy.confirmedAt);
      }
    } else if (["Uploaded variant", "Uploaded product", "Variant MRP", "Product MRP"].includes(method)) {
      const variant = method === "Uploaded variant" || method === "Variant MRP";
      const key = variant ? variantId : productId;
      if (key) record.evidenceReference = (variant ? "v_" : "p_") + key;
      // Historic uploads have no verification timestamp. A stock refresh
      // does not prove the date the ceiling was approved.
      record.lastCheckedAt = method.startsWith("Uploaded") ? null : date(row.lastVerified);
    } else return record;
    record.evidenceType = method || "Documented exemption";
    record.verificationStatus = method ? "verified" : "exempt";
    if (method) record.verifiedMRPPaise = hundredths(item.mrp, "MRP", 1e10);
    return record;
  });
  return { productId, options };
}
module.exports = { report, hasINR };
