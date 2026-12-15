"use strict";

const { Parser } = require("htmlparser2");
const { label } = require("./mrp");
const { hasMarker, concealed } = require("./mrpDeclarations");
const { conflictingGtin } = require("./mrpIdentity");
const { hundredths, restrictedPrice } = require("./pricing");
const { selections } = require("./selection");

const manufacturerHeading = /^(?:manufactured(?: (?:and|&) marketed)? by|manufacturer (?:details|information)|निर्माता का विवरण|निर्माता की जानकारी|നിർമ്മാതാവിന്റെ വിവരങ്ങൾ|உற்பத்தியாளர் விவரங்கள்)$/iu;
const optionHint = /\b(?:sizes?|colou?rs?|variants?|sku)\b|आकार|रंग|साइज़|साइज|वेरिएंट|വലുപ്പം|നിറം|സൈസ്|அளவு|நிறம்/iu;

// Some Shopify themes put a product-wide MRP in the manufacturer disclosure
// and the exact option identities in a separate variant picker. Read those
// two fields only in the same main product panel. No page scripts are run.
function manufacturerPrice(html, row) {
  if (
    row.currency !== "INR" ||
    !row.optionNames?.length ||
    !row.variants?.length ||
    !hasMarker(html) ||
    !Number.isSafeInteger(row.id) ||
    row.id <= 0
  )
    return;
  const prefix = "ProductInfoWrapper-" + row.id + "-";
  const canonicals = [],
    currencies = [],
    disclosures = [],
    pickers = [];
  let depth = 0,
    skip = 0,
    main = 0,
    scope = 0,
    panels = 0,
    picker,
    section;
  const doc = new Parser({
    onopentag(tag, attrs) {
      depth++;
      if (skip) return;
      if (concealed(tag, attrs)) {
        skip = depth;
        if (section?.content) section.body += " ";
        return;
      }
      if (tag === "link" && attrs.rel === "canonical")
        canonicals.push(attrs.href);
      if (
        tag === "meta" &&
        ["og:price:currency", "product:price:currency"].includes(attrs.property)
      )
        currencies.push(attrs.content);
      if (tag === "main") main = depth;
      if (!main) return;
      if (attrs.id?.startsWith(prefix) && attrs.id.endsWith("---MainSection")) {
        panels++;
        scope = depth;
      }
      if (!scope) return;
      if (tag === "script") {
        if (
          attrs.type === "application/json" &&
          Object.hasOwn(attrs, "data-variant-picker-variants")
        )
          picker = { depth, text: "" };
        else skip = depth;
      }
      // Support a native manufacturer disclosure in the same validated
      // product panel. A nested disclosure cannot establish product scope.
      if (tag === "accordeon-component" || tag === "details") {
        if (section) {
          section.ambiguous = true;
          skip = depth;
          return;
        }
        section = { depth, native: tag === "details", title: "", body: "", headings: 0 };
        return;
      }
      if (!section) return;
      if (section.native ? tag === "summary" && depth === section.depth + 1 : tag === "accordeon-btn") {
        section.headings++;
        section.heading = depth;
      }
      if (!section.native && Object.hasOwn(attrs, "data-accordeon-content"))
        section.content = depth;
      if (section.content && tag === "tr") section.row = depth;
      if (section.content && ["p", "li", "br", "div", "tr", "dt"].includes(tag))
        section.body += "\n";
      if (section.content && ["th", "td", "dd", "span", "b", "strong"].includes(tag)) section.body += " ";
    },
    ontext(text) {
      if (skip) return;
      if (picker) picker.text += text;
      else if (section?.heading) section.title += text;
      else if (section?.content)
        section.body += section.row && /^\s+$/.test(text) ? " " : text;
    },
    onclosetag() {
      if (depth === skip) skip = 0;
      if (depth === picker?.depth) {
        pickers.push(picker.text);
        picker = undefined;
      }
      if (depth === section?.heading) {
        section.heading = 0;
        if (section.native) section.content = section.depth;
      }
      if (depth === section?.row) section.row = 0;
      if (depth === section?.content) section.content = 0;
      if (depth === section?.depth) {
        if (manufacturerHeading.test(section.title.trim().replace(/\s+/gu, " ").normalize("NFC")))
          disclosures.push(section.ambiguous || section.headings !== 1 ? "" : section.body);
        section = undefined;
      }
      if (depth === scope) scope = 0;
      if (depth === main) main = 0;
      depth--;
    },
  });
  doc.end(html);
  if (
    panels !== 1 ||
    canonicals.length !== 1 ||
    canonicals[0] !== row.url ||
    !currencies.length ||
    currencies.some((c) => c !== "INR") ||
    disclosures.length !== 1 ||
    pickers.length !== 1 ||
    /[<>]/.test(disclosures[0]) ||
    optionHint.test(disclosures[0].normalize("NFC"))
  )
    return;
  // Do not interpret a size-dependent price or an incomplete picker as a
  // declaration for the entire product. Never use the list or sale price.
  // The same canonical product explicitly declares the currency in its
  // price metadata. Keep unscoped descriptions on the stricter path.
  const value = label(
    disclosures[0].replace(
      /^([ \t]*(?:MRP|maximum retail price)[ \t]*:[ \t]*)(?=\d)/gim,
      "$1INR ",
    ),
  );
  if (!value) return;
  let items;
  try {
    items = JSON.parse(pickers[0]);
  } catch {
    return;
  }
  if (!Array.isArray(items) || items.length !== row.variants.length) return;
  const slots = new Map(items.map((item) => [item?.id, item]));
  if (slots.size !== items.length) return;
  const unit = hundredths(row.variants[0].sourcePrice, "source price", 1e10);
  for (const variant of row.variants) {
    const item = slots.get(variant.id);
    if (
      !item ||
      !variant.sku ||
      item.sku !== variant.sku ||
      conflictingGtin(variant, item) ||
      (item.product_id != null && item.product_id !== row.id) ||
      [item.price_currency, item.priceCurrency, item.currency, item.currencyCode]
        .some(code => code != null && code !== "INR") ||
      item.price !== unit ||
      hundredths(variant.sourcePrice, "source price", 1e10) !== unit ||
      item.requires_selling_plan ||
      restrictedPrice(item)
    )
      return;
    const option = selections(
      row.optionNames.map((name, i) => ({
        name,
        value: item["option" + (i + 1)],
      })),
    );
    if (
      option.invalid ||
      option.color !== variant.color ||
      option.size !== variant.size
    )
      return;
    slots.delete(variant.id);
  }
  return value;
}
module.exports = { manufacturerPrice };
