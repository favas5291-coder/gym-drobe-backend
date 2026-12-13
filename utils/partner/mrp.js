"use strict";
const { hundredths } = require("./pricing");
const field = /^(?:mrp|maximumretailprice|manufacturermrp)$/i;
const key = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[\s._-]/g, "");
function amount(v) {
  if (v && typeof v === "object") {
    if ((v.currencyCode || v.currency || "INR") !== "INR")
      throw Error("Check MRP currency");
    v = v.amount ?? v.value;
  }
  if (!["number", "string"].includes(typeof v)) throw Error("Check MRP amount");
  const text = String(v)
    .trim()
    .replace(/^(?:INR|₹|Rs\.?)\s*/i, "")
    .replace(/\s*INR$/i, "");
  const clean = /^\d{1,3}(?:,\d{2})*,\d{3}(?:\.\d{1,2})?$/.test(text)
    ? text.replace(/,/g, "")
    : text;
  const value = hundredths(clean, "MRP", 1e10);
  if (!value) throw Error("Check MRP amount");
  return value / 100;
}
function amounts(record) {
  const found = [];
  for (const [k, v] of Object.entries(record || {})) {
    if (field.test(key(k)) && v != null && v !== "") found.push(v);
  }
  for (const m of [
    record?.metafields,
    record?.meta_data,
    record?.additionalProperty,
    record?.custom_attributes,
  ].flat()) {
    if (m && field.test(key(m.key || m.name || m.attribute_code)))
      found.push(m.value);
  }
  if (record?.mrpField?.value) {
    let val = record.mrpField.value;
    if (record.mrpField.type === "money")
      try {
        val = JSON.parse(val);
      } catch {
        val = "invalid";
      }
    found.push(val);
  }
  return found;
}
function metadata(obj) {
  const values = amounts(obj);
  return values.length ? { mrpEvidence: values } : {};
}
// Only standalone, explicitly labelled declarations. Exclude crossed-out text,
// scripts, unlabelled prices, ranges, alternative sizes and ambiguous prose.
function label(html) {
  if (typeof html !== "string" || !html) return null;
  const text = html
    .slice(0, 200000)
    .replace(/<(script|style|s|del|strike)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/?(?:p|li|div|br|tr|section)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&#8377;/gi, "₹");
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(?:M\.?R\.?P\.?\b|maximum retail price\b)/i.test(l));
  if (lines.length !== 1) return null;
  const m =
    /^(?:M\.?R\.?P\.?|maximum retail price)\s*[:–-]?\s*(?:INR|₹|Rs\.?)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:\/-)?\s*(?:(?:incl\.?|inclusive)\s+(?:of\s+)?(?:all\s+)?taxes\.?)?$/i.exec(
      lines[0],
    );
  return m ? amount(m[1]) : null;
}
function current(rule, now = Date.now()) {
  return (
    rule && Number(rule.until) > now && rule.confirmedAt <= now && rule.evidence
  );
}
const scopes = new WeakMap();
function covers(rule, raw, v, now) {
  if (!current(rule, now)) return false;
  if (rule.scope === "all") return true;
  if (!scopes.has(rule)) scopes.set(rule, new Set(rule.ids));
  const ids = scopes.get(rule);
  return (
    (rule.scope === "products" && raw.id != null && ids.has(String(raw.id))) ||
    (rule.scope === "variants" &&
      v !== raw &&
      v.id != null &&
      ids.has(String(v.id)))
  );
}
function exempt(c, raw, now = Date.now()) {
  const rule = c.mrpPolicy;
  return (
    rule?.mode === "exempt" &&
    rule.scope === "products" &&
    covers(rule, raw, raw, now)
  );
}
function lookup(c, id) {
  return c.verifiedMrps?.get?.(id) ?? c.verifiedMrps?.[id];
}
function resolve(raw, c, now = Date.now()) {
  const policy = c.mrpPolicy;
  const options = raw.variants || [raw];
  const common = amounts(raw).concat(raw.mrpEvidence || []);
  if (raw.currency && raw.currency !== "INR")
    throw Error("Confirm INR pricing");
  if (
    !common.length &&
    new Set(options.map((v) => String(v.sourcePrice ?? raw.sourcePrice)))
      .size === 1
  ) {
    const value = label(raw.description);
    if (value) common.push(value);
  }
  const prices = options.map((v) => {
    const evidence = [];
    function add(value, method) {
      if (value == null || value === "") return;
      evidence.push({ amount: amount(value), method });
    }
    if (v.currency && v.currency !== "INR") throw Error("Confirm INR pricing");
    const local = v === raw ? [] : amounts(v).concat(v.mrpEvidence || []);
    for (const val of local.length ? local : common)
      add(val, local.length ? "Variant MRP" : "Product MRP");
    if (v !== raw && v.id != null)
      add(lookup(c, "v_" + v.id), "Uploaded variant");
    add(lookup(c, "p_" + raw.id), "Uploaded product");
    if (
      policy?.mode === "compare" &&
      covers(policy, raw, v, now) &&
      ["shopify", "shopify-admin"].includes(c.platform)
    ) {
      add(v.compareAtPrice ?? v.compare_at_price, "Confirmed compare-at");
    }
    if (policy?.mode === "feed" && covers(policy, raw, v, now) && c.mrpBook) {
      add(
        require("./mrpFeed").match(c.mrpBook, raw, v, c.origin),
        "Supplier feed",
      );
    }
    // Enforce the strictest supplied ceiling. Do not allow an upload to
    // increase an explicit manufacturer limit.
    evidence.sort((a, b) => a.amount - b.amount);
    return {
      ...v,
      ...(evidence.length
        ? { mrp: evidence[0].amount, mrpMethod: evidence[0].method }
        : {}),
    };
  });
  return raw.variants ? { ...raw, variants: prices } : prices[0];
}
function stats(raw, c) {
  const p = resolve(raw, c);
  const variants = p.variants || [p];
  return {
    verified: !!variants.length && variants.every((v) => v.mrp > 0),
    missing: variants.filter((v) => !v.mrp).length,
    exempt: exempt(c, raw),
    confirmed: variants.filter((v) => v.mrpMethod === "Confirmed compare-at")
      .length,
    compare: variants.filter(
      (v) => v.compareAtPrice != null && Number(v.compareAtPrice) > 0,
    ).length,
  };
}
module.exports = {
  metadata,
  amount,
  amounts,
  label,
  resolve,
  stats,
  current,
  covers,
  exempt,
  key,
};
