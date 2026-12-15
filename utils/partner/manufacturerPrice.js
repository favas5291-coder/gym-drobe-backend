"use strict";

const { Parser } = require("htmlparser2");
const { label } = require("./mrp");
const { hasMarker, concealed, maximum } = require("./mrpDeclarations");
const { conflictingGtin } = require("./mrpIdentity");
const { hundredths, restrictedPrice } = require("./pricing");
const { selections } = require("./selection");

const manufacturerHeading = /^(?:manufactured(?: (?:and|&) marketed)? by|manufacturer (?:details|information)|निर्माता का विवरण|निर्माता की जानकारी|നിർമ്മാതാവിന്റെ വിവരങ്ങൾ|உற்பத்தியாளர் விவரங்கள்)$/iu;
const optionHint = /\b(?:sizes?|colou?rs?|variants?|sku)\b|आकार|रंग|साइज़|साइज|वेरिएंट|വലുപ്പം|നിറം|സൈസ്|அளவு|நிறம்/iu;

// An explicit group label may cover different current selling prices. The
// supplier must name all variants or every option axis of this exact item.
const allOptions = new RegExp("^" + maximum.source +
  " (?:for all ([a-z &]+)|\\(all ([a-z &]+)\\)) *[:–-] *(?=₹|INR|Rs\\.?)", "i");
function sharedPrice(lines, axes) {
  const declarations = lines.filter(hasMarker);
  if (declarations.length !== 1 || declarations[0].length > 200) return;
  const match = allOptions.exec(declarations[0]);
  if (!match) return;
  const scope = (match[1] || match[2]).trim().toLowerCase();
  if (scope !== "variants") {
    const covered = scope.split(/ (?:and|&) /).map(s => s.replace("colour", "color")).sort();
    const expected = axes.map(a => a.replace("colour", "color") + "s").sort();
    if (!covered.every(s => s === "colors" || s === "sizes") ||
        covered.join(",") !== expected.join(",")) return;
  }
  return label("MRP: " + declarations[0].slice(match[0].length));
}

// T4S storefronts put product details in a sibling Shopify section. Require
// the same template, a main-product picker and every corroborated INR offer
// before accepting a shared MRP. A generic page price is never sufficient.
function productDetails(html, row, matches) {
  if (typeof row.name !== "string" || !row.name.trim() || !html.includes("data-product-featured") ||
      !row.variants.every(v => matches?.has(String(v.id)))) return;
  let depth = 0, mainCount = 0, main, section, feature, info, field, script, skip;
  const mainPanels = [], pickers = [], details = [];
  const parser = new Parser({
    onopentag(tag, attrs) {
      depth++;
      if (skip) return;
      if (concealed(tag, attrs)) {
        if (field) field.ambiguous = true;
        skip = depth;
        return;
      }
      if (tag === "main") { main = depth; mainCount++; }
      if (!main) return;
      if (tag === "section" && !section) {
        const id = /^shopify-section-(template--\d+)__(main|product_details_\w+)$/.exec(attrs.id);
        if (id) section = { depth, template: id[1], product: id[2] === "main" };
      }
      if (!section) return;
      if (section.product) {
        if (attrs["data-product-featured"]) {
          let meta;
          try { meta = JSON.parse(attrs["data-product-featured"]); } catch { skip = depth; return; }
          if (meta?.isMainProduct !== true) { skip = depth; return; }
          feature = depth;
          mainPanels.push({ ...section, meta });
        }
        if (feature && tag === "script" && attrs.class === "pr_variants_json" &&
            attrs.type === "application/json") script = { depth, text: "" };
        return;
      }
      if (tag === "div" && attrs.id === "tab-moreinformation") info = depth;
      if (info && tag === "div" && attrs.class === "metafield-rich_text_field") {
        field = { depth, template: section.template, text: "" };
        details.push(field);
      }
      if (field) {
        if (!["div", "p", "br", "h3", "em", "strong", "b", "span"].includes(tag))
          field.ambiguous = true;
        field.text += ["p", "br", "h3"].includes(tag) ? "\n" : " ";
      }
    },
    ontext(text) {
      if (skip) return;
      if (script) script.text += text;
      if (field) field.text += text;
    },
    onclosetag(tag) {
      if (depth === skip) skip = undefined;
      if (depth === script?.depth) { pickers.push(script.text); script = undefined; }
      if (depth === field?.depth) field = undefined;
      if (field && !skip) field.text += ["p", "br", "h3"].includes(tag) ? "\n" : " ";
      if (depth === info) info = undefined;
      if (depth === feature) feature = undefined;
      if (depth === section?.depth) section = undefined;
      if (depth === main) main = undefined;
      depth--;
    },
  });
  parser.end(html);
  if (mainCount !== 1 || mainPanels.length !== 1 || pickers.length !== 1 || details.length !== 1) return;
  const [{ template, meta }] = mainPanels;
  const [description] = details;
  if (meta.id !== String(row.id) || meta.isGrouped !== false ||
      meta.sectionId !== template + "__main" || description.template !== template ||
      description.ambiguous || /[<>]/.test(description.text)) return;
  const lines = description.text.split(/\r?\n/).map(s => s.trim().replace(/\s+/g, " ")).filter(Boolean);
  const names = lines.filter(line => /^product name *:/i.test(line));
  const normalize = s => s.toLowerCase().replace(/\[\s+/g, "[").replace(/\s+\]/g, "]").trim();
  if (lines[0] !== "Product Details" || names.length !== 1 ||
      normalize(names[0].replace(/^product name *:/i, "")) !== normalize(row.name)) return;
  // Other lines in this panel must be ordinary garment specifications, not
  // qualifications, variant-specific prices, footnotes or other products.
  const specification = /^(?:product name|category|fit|fabric|gsm|available colou?rs|available sizes|country of origin|model height|model wearing) *:/i;
  const sizeTip = /^For a [a-z ,.-]{1,130}\bsize (?:guide|chart)(?: before ordering)?\.$/i;
  const qualification = /₹|\b(?:inr|rs|except|excluding|only|price|discount|apply|applies)\b/i;
  if (lines.slice(1).some(line => !hasMarker(line) &&
      (!(specification.test(line) || sizeTip.test(line)) || qualification.test(line)))) return;
  const value = sharedPrice(lines, row.optionNames);
  if (value) return { value, picker: pickers[0] };
}

// Some Shopify themes put a product-wide MRP in the manufacturer disclosure
// and the exact option identities in a separate variant picker. Read those
// two fields only in the same main product panel. No page scripts are run.
function manufacturerPrice(html, row, matches) {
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
        if (section?.content) section.ambiguous = true;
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
  if (canonicals.length !== 1 ||
    canonicals[0] !== row.url ||
    currencies.some((c) => c !== "INR")) return;
  let value, shared;
  if (!panels) {
    const details = productDetails(html, row, matches);
    if (!details) return;
    value = details.value;
    pickers.push(details.picker);
    shared = true;
  } else {
    if (panels !== 1 || !currencies.length || disclosures.length !== 1 ||
        pickers.length !== 1 || /[<>]/.test(disclosures[0])) return;
    const body = disclosures[0].normalize("NFC");
    if (optionHint.test(body)) {
      const lines = body.split(/\r?\n/).map(s => s.trim().replace(/\s+/g, " ")).filter(Boolean);
      if (lines.length !== 1) return;
      value = sharedPrice(lines, row.optionNames);
      shared = true;
    } else {
      // The same canonical product explicitly declares the currency in its
      // price metadata. Keep unscoped descriptions on the stricter path.
      value = label(body.replace(
        /^([ \t]*(?:MRP|maximum retail price)[ \t]*:[ \t]*)(?=\d)/gim,
        "$1INR ",
      ));
    }
  }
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
    const price = hundredths(variant.sourcePrice, "source price", 1e10);
    if (
      !item ||
      !variant.sku ||
      item.sku !== variant.sku ||
      conflictingGtin(variant, item) ||
      (item.product_id != null && item.product_id !== row.id) ||
      [item.price_currency, item.priceCurrency, item.currency, item.currencyCode]
        .some(code => code != null && code !== "INR") ||
      item.price !== price ||
      (!shared && price !== unit) ||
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
