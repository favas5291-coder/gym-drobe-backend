"use strict";
const { hundredths, restrictedPrice } = require("./pricing");
const field = /^(?:mrp|max(?:imum)?retailprice|manufacturermrp)(?:inr|\((?:inr|₹)\))?$/i;
const key = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[\s._-]/g, "");
const foreignCurrency = (v) =>
  [v.currencyCode, v.currency_code, v.currency, v.priceCurrency, v.price_currency]
    .some((c) => c && c !== "INR");
function amount(v) {
  if (v && typeof v === "object") {
    if (foreignCurrency(v)) throw Error("Check MRP currency");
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
function money(m) {
  if (foreignCurrency(m)) return { currency: "invalid" };
  if (m.type === "money" && typeof m.value === "string") {
    try {
      return JSON.parse(m.value);
    } catch {
      // Reject at product validation, without aborting the whole source page.
      return "invalid";
    }
  }
  const currency = m.priceCurrency || m.currency || m.currencyCode;
  return currency ? { amount: m.value, currency } : m.value;
}
function amounts(record) {
  const found = [];
  for (const [k, v] of Object.entries(record || {})) {
    if (field.test(key(k)) && v != null && v !== "") found.push(v);
  }
  for (const m of [
    record?.metafields?.nodes ?? record?.metafields,
    ...(Array.isArray(record?.metafields?.edges)
      ? record.metafields.edges.map((edge) => edge?.node)
      : []),
    record?.meta_data,
    record?.additionalProperty,
    record?.custom_attributes,
    record?.extension_attributes?.custom_attributes,
  ].flat()) {
    if (
      m &&
      field.test(key(m.key || m.name || m.attribute_code || m.propertyID))
    )
      found.push(money(m));
  }
  for (const m of [
    record?.mrpField,
    record?.maxRetailField,
    record?.manufacturerField,
  ]) {
    if (m?.value != null && m.value !== "") found.push(money(m));
  }
  // WooCommerce product attributes can be shared specs or variant choices.
  // Only a single, explicitly non-varying MRP is product-wide.
  if (Array.isArray(record?.attributes)) {
    for (const a of record.attributes) {
      if (
        a?.variation === false &&
        field.test(key(a.name)) &&
        Array.isArray(a.options) &&
        a.options.length === 1
      ) {
        found.push(money({ ...a, value: a.options[0] }));
      }
    }
  }
  // An Offer can contain several figures (selling price, list price, fees).
  // Only an unqualified, explicitly named maximum in INR is a ceiling.
  for (const spec of [record?.priceSpecification].flat()) {
    if (
      !spec ||
      spec.price == null ||
      spec.validFrom ||
      spec.validThrough ||
      spec.eligibleQuantity ||
      spec.eligibleCustomerType ||
      spec.validForMemberTier ||
      spec.referenceQuantity ||
      spec.priceValidUntil
    )
      continue;
    const type = String(spec.priceType || spec.name || "").replace(
      /^https?:\/\/schema\.org\//i,
      "",
    );
    if (field.test(key(type)))
      found.push({
        amount: spec.price,
        ...(spec.priceCurrency || record.priceCurrency
          ? { currency: spec.priceCurrency || record.priceCurrency }
          : {}),
      });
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
  if (typeof html !== "string" || !html || html.length > 200000) return null;
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(
      /<(script|style|template|noscript|s|del|strike)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      " ",
    )
    .replace(
      /<([a-z][\w:-]{0,50})\b[^<>]{0,2048}(?:\shidden\b|line-through|display\s*:\s*none)[^<>]*>[\s\S]*?<\/\1\s*>/gi,
      " ",
    )
    .replace(/<\/?(?:p|li|div|br|tr|section)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&#(?:8377|x20b9);/gi, "₹");
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\s+/g, " "))
    .filter((l) => /^(?:M\.? ?R\.? ?P\b|max(?:imum)? retail price\b)/i.test(l));
  if (lines.length !== 1) return null;
  const declaration = lines[0]
    .replace(/\(\s*(?:incl\.?|inclusive) (?:of )?(?:all )?taxes\.?\s*\)/gi, " ")
    // Explicit currency in a supplier table header is equivalent to the
    // rupee prefix. Do not infer INR from an unlabelled amount.
    .replace(/^(M\.? ?R\.? ?P\.?|max(?:imum)? retail price) ?\(\s*(INR|₹)\s*\) ?[:–-]? ?(?=\d)/i, "$1 $2 ")
    .replace(/ +/g, " ")
    .trim();
  const m =
    /^(?:M\.? ?R\.? ?P\.?|max(?:imum)? retail price) ?[:–-]? ?(?:INR|₹|Rs\.?) ?([\d,]+(?:\.\d{1,2})?) ?(?:\/-)? ?(?:(?:incl\.?|inclusive) (?:of )?(?:all )?taxes\.?)?$/i.exec(
      declaration,
    );
  return m ? amount(m[1]) : null;
}
function current(rule, now = Date.now()) {
  return (
    rule && Number(rule.until) > now && rule.confirmedAt <= now && rule.evidence
  );
}
const scopes = new WeakMap();
function covers(rule, raw, v, now, platform) {
  if (!current(rule, now)) return false;
  if (rule.scope === "all") return true;
  if (!scopes.has(rule)) scopes.set(rule, new Set(rule.ids));
  const ids = scopes.get(rule);
  const isProduct = rule.scope === "products";
  if (!isProduct && (rule.scope !== "variants" || v === raw)) return false;
  const id = isProduct ? raw.id : v.id;
  if (id == null) return false;
  if (ids.has(String(id))) return true;
  // A scoped Shopify price approval can arrive via the Admin API (GID)
  // and be checked against the public storefront (numeric ID), or vice versa.
  if (!["shopify", "shopify-admin"].includes(platform)) return false;
  const kind = isProduct ? "Product" : "ProductVariant";
  const numeric = shopifyId(id, kind, platform);
  return /^[1-9][0-9]*$/.test(numeric) &&
    ids.has(numeric === String(id) ? "gid://shopify/" + kind + "/" + numeric : numeric);
}
function exempt(c, raw, now = Date.now()) {
  const rule = c.mrpPolicy;
  return (
    rule?.mode === "exempt" &&
    rule.scope === "products" &&
    covers(rule, raw, raw, now)
  );
}

// Only after the adapter matches the exact variant against a current INR
// offer. Shopify Ajax uses paise, while the catalogue uses decimal rupees.
// Keep this as private evidence. A supplier approval does not create an offer.
function applyAjaxComparison(c, raw, variant, ajax, live) {
  const policy = c.mrpPolicy;
  const paise = live.compare_at_price;
  if (
    c.platform !== "shopify" || c.currency !== "INR" || raw.currency !== "INR" ||
    policy?.mode !== "compare" || !covers(policy, raw, variant, Date.now(), c.platform) ||
    !Number.isSafeInteger(paise) || paise <= 0 || paise > 1e10 ||
    !Number.isSafeInteger(raw.id) || raw.id <= 0 || ajax.id !== raw.id ||
    !Number.isSafeInteger(variant.id) || variant.id <= 0 || live.id !== variant.id ||
    (live.product_id != null && live.product_id !== raw.id) ||
    typeof variant.sku !== "string" || !variant.sku.trim() || live.sku !== variant.sku ||
    [ajax, live].some(v => foreignCurrency(v) ||
      (v.compare_at_price_currency && v.compare_at_price_currency !== "INR")) ||
    restrictedPrice(ajax, live) ||
    hundredths(variant.sourcePrice, "source price", 1e10) !== live.price
  ) return;
  const existing = variant.compareAtPrice;
  if (existing == null || existing === "" || amount(existing) > paise / 100)
    variant.compareAtPrice = (paise / 100).toFixed(2);
}
// A Shopify Admin global ID and its public numeric ID identify one resource
// within the same connection. Do not alias different stores, kinds or platforms.
function shopifyId(id, kind, platform) {
  const value = String(id ?? "");
  if (!["shopify", "shopify-admin"].includes(platform)) return value;
  const gid = /^gid:\/\/shopify\/(Product|ProductVariant)\/([1-9][0-9]*)$/.exec(
    value,
  );
  return gid && gid[1] === kind ? gid[2] : value;
}
// An explicit Shopify variant link identifies one option only. Preserve
// the parent URL for an independent origin and product-path check. Never
// discard an unknown query (selling plans, offers, other market selectors).
function shopifyVariantLink(href) {
  const link = new URL(href);
  const params = link.searchParams;
  if (!params.has("variant")) return null;
  if (!/^\/products\/[a-z0-9_-]+\/?$/i.test(link.pathname) ||
      link.hash || params.getAll("variant").length !== 1 ||
      !/^[1-9][0-9]*$/.test(params.get("variant"))) return null;
  for (const [name, val] of params) {
    if (name === "variant" || /^utm_/i.test(name)) continue;
    if (params.getAll(name).length === 1 &&
        ((name === "country" && val === "IN") ||
         (name === "currency" && val === "INR"))) continue;
    return null;
  }
  const variant = params.get("variant");
  link.search = "";
  link.pathname = link.pathname.replace(/\/$/, "");
  return { product: link.href, variant };
}
function lookup(c, id, variant) {
  if (id == null || id === "") return;
  const kind = variant ? "ProductVariant" : "Product";
  const prefix = variant ? "v_" : "p_";
  const read = (value) =>
    c.verifiedMrps?.get?.(prefix + value) ?? c.verifiedMrps?.[prefix + value];
  const exact = read(id);
  if (!["shopify", "shopify-admin"].includes(c.platform)) return exact;
  const numeric = shopifyId(id, kind, c.platform);
  if (!/^[1-9][0-9]*$/.test(numeric)) return exact;
  const alias = read(
    numeric === String(id) ? "gid://shopify/" + kind + "/" + numeric : numeric,
  );
  if (exact != null && alias != null && amount(exact) !== amount(alias))
    throw Error("Conflicting supplier MRPs for one Shopify identifier.");
  return exact ?? alias;
}
function resolve(raw, c, now = Date.now()) {
  const policy = c.mrpPolicy;
  const options = raw.variants || [raw];
  const common = amounts(raw).concat(raw.mrpEvidence || []);
  const explicitProduct = common.length > 0;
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
  const checked = raw.pageMrp && require("./pageMrp").readCache(raw, c, now);
  const prices = options.map((v) => {
    const evidence = [];
    function add(value, method) {
      if (value == null || value === "") return;
      evidence.push({ amount: amount(value), method });
    }
    if (v.currency && v.currency !== "INR") throw Error("Confirm INR pricing");
    const local = v === raw ? [] : amounts(v).concat(v.mrpEvidence || []);
    if (
      v !== raw &&
      !local.length &&
      v.description &&
      v.description !== raw.description
    ) {
      const value = label(v.description);
      if (value) local.push(value);
    }
    // An explicit product ceiling still applies if a variant also has
    // a declaration. Description-only labels remain a fallback.
    for (const val of local) add(val, "Variant MRP");
    if (explicitProduct || !local.length)
      for (const val of common) add(val, "Product MRP");
    if (v !== raw && v.id != null)
      add(lookup(c, v.id, true), "Uploaded variant");
    add(lookup(c, raw.id, false), "Uploaded product");
    if (
      policy?.mode === "compare" &&
      covers(policy, raw, v, now, c.platform) &&
      ["shopify", "shopify-admin"].includes(c.platform)
    ) {
      add(v.compareAtPrice ?? v.compare_at_price, "Confirmed compare-at");
    }
    if (policy?.mode === "feed" && covers(policy, raw, v, now, c.platform) && c.mrpBook) {
      add(
        require("./mrpFeed").match(c.mrpBook, raw, v, c.origin, c.platform),
        "Supplier feed",
      );
    }
    if (checked) add(checked.get(String(v.id)), "Official variant page");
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
  isMrpField: (name) => field.test(key(name)),
  shopifyId,
  shopifyVariantLink,
  applyAjaxComparison,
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
