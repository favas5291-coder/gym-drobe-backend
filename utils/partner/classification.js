"use strict";

// Keep storefront collection names as category keys. More specific styles
// belong in subcategory, never in a second spelling of a collection key.
const types = [
  [
    /\b(?:gym|sports?|training|duffel|duffle|shoe|roll ?top|hybrid) bags?\b|\b(?:backpacks?|duffels?|duffles?)\b/,
    "BAG",
    "Gym Bags",
  ],
  [/\b(?:fanny|waist) (?:bags?|packs?)\b/, "BAG", "Waist Bags"],
  [/\bshakers?\b/, "Shaker Bottles", "Protein Shakers"],
  [/\btumblers?\b/, "Tumbler"],
  [/\b(?:coffee|travel|insulated) mugs?\b/, "Accessories", "Mugs"],
  [/\b(?:sports?|water|gym|gallon|glass) bottles?\b/, "Water Bottles"],
  [
    /\b(?:wrist wraps?|wrist straps?|lifting straps?|lifting belts?|gym gloves?|training gloves?|resistance bands?|weightlifting belts?|knee sleeves?|ankle straps?|skipping ropes?|jump ropes?|yoga mats?)\b/,
    "Accessories",
    "Training Accessories",
  ],
  [/\bsocks?\b/, "Socks"],
  [/\btowels?\b/, "Gym Towels"],
  [/\b(?:necklaces?|pendants?|bracelets?|jewellery|jewelry)\b/, "Jewellery"],
  [/\b(?:sports?|training|gym) bras?\b/, "Sports Bras"],
  [
    /\b(?:training|cross training|gym|lifting|weightlifting) (?:shoes?|trainers?)\b/,
    "Gym Shoes",
    "Training Shoes",
  ],
  [/\brunning shoes?\b/, "Gym Shoes", "Running Shoes"],
  [/\bsneakers?\b/, "SNEAKERS"],
  [/\b(?:shoes?|trainers?|footwear)\b/, "Gym Shoes"],
  [/\b(?:hoodies?|hooded sweatshirts?)\b/, "Hoodies"],
  [/\b(?:wind ?cheaters?|windbreakers?|jackets?|zip ups?)\b/, "Jackets"],
  [/\bsweatshirts?\b/, "Sweatshirts"],
  [/\bpullovers?\b/, "Workout Clothes", "Pullovers"],
  [/\bskorts?\b/, "Skorts"],
  [/\bshorts\b/, "Shorts"],
  [/\b(?:running|workout|training|gym) short\b(?! sleeves?\b)/, "Shorts"],
  [/\b(?:leggings?|tights)\b/, "Leggings"],
  [/\btrack ?pants?\b/, "Joggers", "Track Pants"],
  [/\b(?:loose|straight|slim|casual) tracks?\b(?! (?:suits?|jackets?)\b)/, "Joggers", "Track Pants"],
  [/\bsweat ?pants?\b/, "Joggers", "Sweatpants"],
  [/\bcargos?\b/, "Workout Clothes", "Cargo Pants"],
  [/\bjoggers?\b/, "Joggers"],
  [/\bpants\b/, "Workout Clothes", "Pants"],
  [
    /\bcompression\b.*\b(?:t ?shirts?|tees?)\b/,
    "Compression T-shirt",
    "Compression Wear",
  ],
  [
    /\bover ?sized?\b.*\b(?:t ?shirts?|tees?)\b/,
    "T-Shirts",
    "Oversized T-shirts",
  ],
  [
    /\bcrop(?:ped)? (?:tops?|tees?|t ?shirts?)\b/,
    "Workout Clothes",
    "Crop Tops",
  ],
  [/\b(?:t ?shirts?|tees?)\b/, "T-Shirts"],
  [
    /\b(?:tanks?|tank tops?|stringers?|vests?|sleeveless shirts?)\b/,
    "Tank Tops",
  ],
  [/\bcompression (?:fit|wear)\b/, "Compression Wear"],
  [/\bcreatine\b/, "CREATINE"],
  [/\bpre ?workouts?\b/, "Pre-Workout"],
  [/\bfish ?oils?\b/, "Fish Oil"],
  [/\b(?:whey|proteins?|casein)\b/, "Protein"],
  [
    /\b(?:perfumes?|fragrances?|eau de parfum|eau de toilette)\b/,
    "Grooming",
    "Fragrances",
  ],
  [/\b(?:deodorants?|antiperspirants?|hygiene)\b/, "HYGIENE"],
  [
    /\b(?:vitamins?|multivitamins?|bcaa|eaa|electrolytes?|amino acids?)\b/,
    "Supplements",
  ],
  [/\bcaps?\b/, "Caps"],
  [/\b(?:polo shirts?|signature polo|muscle fit polo)\b/, "Workout Clothes", "Polo Shirts"],
  [/\b(?:modal|cotton)(?: [a-z]+)? (?:trunks|briefs?)\b/, "Workout Clothes", "Innerwear"],
];
const broad =
  /^(?:apparel|clothing|accessories|supplements?|grooming|footwear|gym shoes|activewear|sportswear|workout clothes|products?|sports nutrition|nutrition|gear)$/;
function clean(value) {
  return typeof value === "string"
    ? value
        .slice(0, 5000)
        .replace(/<[^>]*>/g, " ")
        .replace(/(?:&nbsp;|&#160;)/gi, " ")
        .trim()
        .replace(/\s+/g, " ")
    : "";
}
function key(value) {
  return clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
function metadata(raw) {
  return [raw.collections, raw.tags]
    .flat()
    .slice(0, 250)
    .map((t) => clean(typeof t === "string" ? t : (t?.title ?? t?.name)))
    .filter(Boolean);
}
function audience(raw, labels) {
  const description = key(raw.description)
    .match(
      /\b(?:unisex|for (?:men|women|males?|females?)(?: (?:and |or )?(?:men|women))?)\b/g,
    )
    ?.join(" ");
  for (const value of [
    [raw.gender, raw.target_gender, raw.audience].map(clean).join(" "),
    [raw.name, raw.category].map(clean).join(" "),
    description,
    labels.join(" "),
  ]) {
    const candidate = key(value);
    if (/\bunisex\b|^all(?: genders)?$/.test(candidate)) return "unisex";
    const women = /\b(?:women|womens|females?|ladies)\b/.test(candidate);
    const men = /\b(?:men|mens|males?)\b/.test(candidate);
    if (men || women) return men === women ? "unisex" : women ? "women" : "men";
  }
  // The GymDrobe department for sports bras applies only as a fallback.
  if (typeOf(raw.name)?.[1] === "Sports Bras") return "women";
  // The catalogue's default shows the listing without a gender restriction.
  return "unisex";
}
function typeOf(value) {
  const text = key(value);
  return types.find(([pattern]) => pattern.test(text));
}
function classify(raw, source = {}) {
  const labels = metadata(raw);
  const gender = audience(raw, labels);
  const supplied = clean(raw.category);
  const subcategory = clean(raw.subcategory);
  // The product normalizer applies the administrator's mapped value next.
  const mappings = source.categoryMap;
  if (supplied && mappings) {
    if (
      mappings instanceof Map
        ? mappings.has(supplied)
        : Object.hasOwn(mappings, supplied)
    )
      return { category: supplied, subcategory, gender };
    const token = key(supplied);
    const keys =
      mappings instanceof Map ? [...mappings.keys()] : Object.keys(mappings);
    const aliases = token ? keys.filter((k) => key(k) === token) : [];
    if (aliases.length === 1)
      return { category: aliases[0], subcategory, gender };
    if (aliases.length > 1)
      throw Error(
        "Several approved categories match this source label. Review the category mapping.",
      );
  }
  const titleType = typeOf(raw.name);
  const suppliedType = typeOf(supplied);
  let selected = titleType || suppliedType;
  if (!selected && !supplied) {
    const signals = labels.map(typeOf).filter(Boolean);
    if (signals.length && signals.every((t) => t[1] === signals[0][1]))
      selected = signals[0];
    if (
      !signals.length &&
      /\b(?:pendant|necklace)\b/i.test(clean(raw.description))
    )
      selected = typeOf("necklace");
  }
  // Preserve specialist partner categories without a known equivalent.
  if (supplied && !suppliedType && !broad.test(key(supplied)))
    return { category: supplied, subcategory, gender };
  return {
    category: selected?.[1] || supplied,
    subcategory: subcategory || selected?.[2] || "",
    gender,
  };
}
module.exports = { classify };
