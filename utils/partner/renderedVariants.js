"use strict";

const { secureUrl } = require("./access");
const { restrictedPrice, hundredths } = require("./pricing");
const { active } = require("./offers");
const { selections } = require("./selection");
const { axes: optionFacts, facts: productFacts } = require("./productFacts");
const { gtins } = require("./mrpIdentity");
const { readDetails, selectAndRead } = require("./renderedDom");

const fields = new Map([
  ["fabric", "Material"], ["material", "Material"], ["fit", "Fit"],
  ["gender", "Gender"], ["dimensions", "Dimensions"], ["weight", "Weight"],
  ["size guide", "Size guide"], ["size chart", "Size guide"], ["care instructions", "Care instructions"],
  ["return policy", "Return policy"], ["ingredients", "Ingredients"], ["servings", "Servings"],
  ["servings per container", "Servings per container"], ["serving size", "Serving size"],
  ["allergens", "Allergens"], ["warnings", "Warnings"], ["label details", "Label details"],
]);
const clean = (value, limit = 500) => typeof value === "string" && !/[<>\x00-\x08\x0e-\x1f]/.test(value) &&
  value.length <= limit ? value.trim().replace(/\s+/g, " ") : "";
const identifier = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(value);

// Only allowlisted, unambiguous, plain text. No pricing or approvals can
// come from description fields, scripts, prose, or hidden form controls.
function details(product, pairs) {
  const facts = new Map();
  const add = (name, value) => {
    const key = fields.get(clean(name, 60).toLowerCase());
    const text = clean(value);
    if (key && text) facts.set(key, !facts.has(key) || facts.get(key) === text ? text : "");
  };
  for (const key of ["material", "fit", "dimensions", "ingredients", "servings", "allergens", "warnings",
    "care_instructions", "return_policy"]) add(key.replaceAll("_", " "), product[key]);
  add("gender", product.audience?.suggestedGender);
  if (Array.isArray(product.additionalProperty) && product.additionalProperty.length <= 32)
    for (const field of product.additionalProperty) add(field?.name, field?.value);
  if (Array.isArray(pairs) && pairs.length <= 32)
    for (const pair of pairs) if (Array.isArray(pair)) add(pair[0], pair[1]);
  const specifications = Object.fromEntries([...facts].filter(([, value]) => value));
  const additionalProperty = Object.entries(specifications).map(([name, value]) => ({ name, value }));
  return {
    ...productFacts({ additionalProperty }),
    ...(specifications.Gender && { gender: specifications.Gender }),
    ...(specifications["Size guide"] && { sizeChart: specifications["Size guide"] }),
    ...(specifications["Care instructions"] && { careInstructions: [specifications["Care instructions"]] }),
    ...(Object.keys(specifications).length && { specifications }),
  };
}

const aliases = new Map([["colour", "color"], ["flavour", "flavor"], ["pack size", "pack"],
  ["net weight", "weight"]]);
const axis = key => {
  const name = clean(key, 40).toLowerCase().replace(/^https?:\/\/schema\.org\//, "");
  return aliases.get(name) || name;
};
function optionsFor(item, axes) {
  const properties = [].concat(item.additionalProperty || []);
  return axes.map(name => {
    const entries = Object.keys(item).filter(key => axis(key) === name).map(key => item[key]);
    for (const property of properties)
      if (axis(property?.name) === name) entries.push(property.value);
    const raw = entries[0];
    const value = name === "weight" && raw?.["@type"] === "QuantitativeValue" &&
      /^\d+(?:\.\d+)?$/.test(String(raw.value)) && clean(raw.unitText, 10)
      ? raw.value + " " + raw.unitText : raw;
    return { name, value: entries.length === 1 ? clean(value, 80) : "" };
  });
}

function variant(item, group, axes, url, origin) {
  if (item?.["@type"] !== "Product" || !identifier(item.productID) ||
      (item.brand != null && clean(item.brand.name || item.brand, 100) !== clean(group.brand?.name || group.brand, 100)) ||
      (item.sku != null && !identifier(item.sku)) ||
      (item.inProductGroupWithID != null && item.inProductGroupWithID !== group.productGroupID) ||
      (item.isVariantOf != null && (!group["@id"] || (item.isVariantOf["@id"] || item.isVariantOf) !== group["@id"]))) return;
  const options = optionsFor(item, axes);
  const { color, size, invalid } = selections(options);
  if (invalid || !options.length) return;
  const offers = [].concat(item.offers || []);
  const offer = offers[0];
  if (offers.length !== 1 || offer?.["@type"] !== "Offer" || offer.priceCurrency !== "INR" ||
      offer.priceSpecification || restrictedPrice(item, offer) || (offer.sku != null && offer.sku !== item.sku) ||
      !hundredths(offer.price, "price", 1e10) || require("./deferredStock").restriction(item, offer) ||
      !active({ saleStart: offer.validFrom, saleEnd: offer.priceValidUntil ?? offer.validThrough }, {})) return;
  const stock = typeof offer.availability === "string" && /^https?:\/\/schema\.org\/(InStock|OutOfStock)$/.exec(offer.availability);
  if (!stock) return;
  const available = stock[1] === "InStock";
  // Only retain exact clean selection links supplied by the page. A
  // canonical group URL is not itself a selectable variant URL.
  let variantUrl;
  for (const value of [item.url, offer.url]) {
    if (value == null) continue;
    if (!clean(value, 2048)) return;
    const link = new URL(value, url).href;
    if (link === url) continue;
    if (link !== url + "?variant=" + item.productID) return;
    variantUrl = link;
  }
  const images = [].concat(item.image || []).map(image => {
    const link = clean(typeof image === "string" ? image : image?.url, 2048);
    if (!link || /(?:[?#&](?:password|secret|token|signature|auth|key|session|nonce|customer|email)=)/i.test(link))
      throw Error("Invalid variant photo");
    return secureUrl(new URL(link, url).href, origin);
  });
  const codes = gtins(item);
  if (!images.length || images.length > 20 || codes.length > 1) return;
  return {
    id: item.productID, ...(item.sku && { sku: item.sku }), ...(codes.length && { barcode: codes[0] }),
    ...(variantUrl && { variantUrl, url: variantUrl }), options, ...optionFacts(options),
    color, size, images, sourcePrice: offer.price, currency: "INR",
    // Observations are not a stock allowance, sale permission or an MRP.
    observedAvailability: available, publicationRestricted: true,
    observation: {
      scope: "variant", url: variantUrl || url, currency: "INR", state: "unverified",
      taxIncluded: typeof offer.valueAddedTaxIncluded === "boolean" ? offer.valueAddedTaxIncluded : null,
    },
  };
}

async function inspectGroup(page, group, url, source) {
  const items = group.hasVariant;
  const axes = [].concat(group.variesBy || []).map(axis);
  if (group["@type"] !== "ProductGroup" || !identifier(group.productGroupID) ||
      !clean(group.name, 200) || !clean(group.url, 2048) || new URL(group.url, url).href !== url ||
      restrictedPrice(group) || !Array.isArray(items) || !items.length || items.length > 64 ||
      !axes.length || new Set(axes).size !== axes.length ||
      axes.some(key => !["color", "size", "weight", "pack", "flavor"].includes(key))) return [];
  const declared = items.map(item => {
    try { return variant(item, group, axes, url, source.origin); } catch { return null; }
  });
  const ids = items.map(item => item?.productID);
  const skus = items.map(item => clean(item?.sku, 100).toUpperCase());
  const tuples = items.map(item => {
    if (!item || typeof item !== "object") return null;
    const result = selections(optionsFor(item, axes));
    return result.invalid ? null : JSON.stringify([result.color, result.size]).toLowerCase();
  });
  const unique = (keys, i) => keys.indexOf(keys[i]) === keys.lastIndexOf(keys[i]);
  const variants = [];
  const deadline = Date.now() + 3300;
  // Only visit explicitly declared combinations. Never take a Cartesian
  // product, infer disabled options are sold out, or reuse the first price.
  for (const [i, v] of declared.entries()) {
    if (Date.now() >= deadline) break;
    if (!v || !unique(ids, i) || !unique(tuples, i) || (skus[i] && !unique(skus, i))) continue;
    const matched = await page.evaluate(selectAndRead, { options: v.options, id: v.id, sku: v.sku,
      price: v.sourcePrice, image: v.images[0], status: v.observedAvailability });
    if (matched === true) {
      // Details can change with flavour or size. Capture them within the
      // inspected option, never copy the first nutrition panel to siblings.
      Object.assign(v, details(items[i], await page.evaluate(readDetails)));
      v.observation.inspectedAt = new Date().toISOString();
      variants.push(v);
    }
  }
  if (!variants.length) return [];
  const images = [...new Set(variants.flatMap(v => v.images))].slice(0, 100);
  const shared = variants.length === items.length
    ? Object.entries(variants[0].specifications || {}).filter(([key, value]) =>
      variants.every(v => v.specifications?.[key] === value))
    : [];
  return [{
    id: group.productGroupID, name: clean(group.name, 200), url,
    brand: clean(group.brand?.name || group.brand, 100), category: clean(group.category, 100),
    ...details(group, shared), currency: "INR", optionNames: axes, labels: selections(variants[0].options).labels,
    images, colorImages: require("./media").galleries(variants), variants,
    renderedDraft: true, publicationRestricted: true, fulfillmentReady: false,
    renderInspection: { declared: items.length, observed: variants.length, incomplete: variants.length !== items.length },
    ...(variants.length !== items.length && { missingVariants: true }),
  }];
}

module.exports = { inspectGroup, details };
