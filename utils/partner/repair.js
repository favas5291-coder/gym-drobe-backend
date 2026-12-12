"use strict";
// Only use specific product-type signals. A fallback applies to unmapped items.
const categories = [
  [/\bcompression\b.*\b(?:t[ -]?shirt|tee)\b/i, "Compression T-shirt"],
  [/\b(?:sweatpants?|track *pants?|joggers?)\b/i, "Joggers"],
  [/\bhoodies?\b/i, "Hoodies"],
  [/\b(?:wind ?cheaters?|zip[ -]?up|jackets?)\b/i, "Jackets"],
  [/\bskorts?\b/i, "Skorts"],
  [/\b(?:t[ -]?shirts?|tees?)\b/i, "T-Shirts"],
  [/\b(?:backpacks?|gym bags?)\b/i, "Gym bags"],
  [/\bshakers?\b/i, "Shaker Bottles"],
  [/\btumblers?\b/i, "Tumbler"],
  [/\bcaps?\b/i, "Caps"],
  [/\b(?:necklace|pendant)\b/i, "Jewellery"],
];
function classify(raw) {
  const name = String(raw.name || "");
  const text =
    name + " " + (raw.category || "") + " " + [raw.tags].flat().join(" ");
  const women = /\bwomen\b/i.test(text),
    men = /\bmen\b/i.test(text);
  return {
    category:
      categories.find(([pattern]) => pattern.test(name))?.[1] ||
      (/\b(?:pendant|necklace)\b/i.test(raw.description) ? "Jewellery" : ""),
    gender: women === men ? "unisex" : women ? "women" : "men",
  };
}
function prepare(raw, c) {
  if (!c.repairEnabled || !raw) return raw;
  const { category, gender } = classify(raw);
  const lookup = (key) => c.verifiedMrps?.get?.(key) ?? c.verifiedMrps?.[key];
  const decorate = (v) => {
    const limits = [
      v !== raw && v.id != null && lookup("v_" + v.id),
      lookup("p_" + raw.id),
    ].filter(Boolean);
    const limit = limits.length ? Math.min(...limits) : null;
    const mrp = v.mrp ?? raw.mrp;
    if (!limit) return v;
    return { ...v, mrp: mrp == null ? limit : Math.min(Number(mrp), limit) };
  };
  return {
    ...decorate(raw),
    category:
      typeof raw.category === "string"
        ? raw.category.trim().replace(/\s+/g, " ") || category
        : raw.category || category,
    subcategory:
      raw.subcategory ||
      (raw.category && category && category !== raw.category ? category : ""),
    images: Array.isArray(raw.images)
      ? [...new Set(raw.images.filter(Boolean))]
      : raw.images,
    gender: raw.gender || gender,
    ...(Array.isArray(raw.variants)
      ? { variants: raw.variants.map(decorate) }
      : {}),
  };
}
function statusOnly(v, c) {
  return (
    c.repairEnabled &&
    c.platform === "shopify" &&
    v.stock == null &&
    typeof v.availability === "boolean" &&
    v.id != null
  );
}
module.exports = { classify, prepare, statusOnly };
