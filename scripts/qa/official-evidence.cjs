"use strict";

// Anonymous, read-only diagnostics. A name match only selects a page to
// inspect. Nothing collected by this script is written to a supplier record.
const { Parser } = require("htmlparser2");
const { fetchPage } = require("../../utils/partner/crawl");
const { shopify } = require("../../utils/partner/adapters");
const { extract, usable } = require("../../utils/partner/pageMrp");
const { resolve } = require("../../utils/partner/mrp");
const { hundredths, quote } = require("../../utils/partner/pricing");
const target = "bold arc oversized t shirt women s";
const sample = [
  "bold arc oversized t shirt", "easy move leggings", "drift oversize waffle tank",
  "flagship straight fit trackpants", "compression half sleeves t shirt",
  "compression full sleeves t shirt", "dry fit delt tank top",
  "curves flex crop compression t shirt", "nova racerback sports bra tank",
  "coitonic signature cap",
  "off duty oversize hoodie", "off duty straight fit sweatpants", "old school raw wash sweatpants",
  "velocity wind cheater", "old school raw wash hoodie", "flex belle crop top",
];
const clean = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const label = /\b(?:m\.?\s*r\.?\s*p|max(?:imum)?\s+retail\s+price)\b/i;

// Count possible label locations to detect markup our extractor may miss.
// Text in JavaScript, styling or unrelated cards is never proof of an MRP.
function hints(html) {
  const counts = { text: 0, structured: 0, otherScripts: 0, metadata: 0 };
  const stack = [];
  const parser = new Parser({
    onopentag(tag, attrs) {
      const kind = tag === "script"
        ? (/^application\/(?:ld\+)?json$/i.test(attrs.type) ? "structured" : "otherScripts")
        : ["style", "noscript", "template"].includes(tag) ? "ignore" : stack.at(-1) || "text";
      stack.push(kind);
      if (tag === "meta" && [attrs.name, attrs.property, attrs.content].some(v => label.test(v || "")))
        counts.metadata++;
    },
    ontext(value) {
      const kind = stack.at(-1) || "text";
      if (kind !== "ignore" && label.test(value)) counts[kind]++;
    },
    onclosetag() { stack.pop(); },
  });
  parser.end(html);
  return counts;
}

// Count public evidence in the catalogue independently of private supplier
// confirmations. A comparison alone never authorizes a price or activation.
function comparisonCoverage(rows, source) {
  const counts = {explicit: 0, comparisonOnly: 0, neither: 0, invalid: 0, productsWithComparisonOnly: 0};
  for (const row of rows) {
    let found = false;
    let variants;
    try {
      if (!usable(row, source) || row.unsupported) throw Error("unmatched");
      variants = resolve(row, source).variants;
    } catch {
      counts.invalid += row.variants?.length || 1;
      continue;
    }
    for (const v of variants) {
      if (v.mrp > 0) counts.explicit++;
      else if (Number(v.compareAtPrice) > 0 && Number.isFinite(Number(v.compareAtPrice))) {
        counts.comparisonOnly++;
        found = true;
      } else counts.neither++;
    }
    if (found) counts.productsWithComparisonOnly++;
  }
  return counts;
}

async function audit(source, read = fetchPage, log = console.log) {
  const rows = new Map();
  let complete = false;
  // Use only the same allowed catalogue URLs as the production adapter.
  for (let n = 1; n <= 3; n++) {
    const url = source.origin + "/products.json?limit=50&page=" + n;
    const result = await read(source, url, ["application/json"]);
    if (result.url !== url) throw Error("catalogue location changed");
    const { products } = JSON.parse(result.buffer.toString("utf8"));
    if (!Array.isArray(products) || products.length > 50) throw Error("catalogue invalid");
    for (const p of products) {
      if (rows.has(p.id)) throw Error("duplicate product identity");
      rows.set(p.id, shopify(p, source));
    }
    if (products.length < 50) { complete = true; break; }
  }
  const all = [...rows.values()];
  log("OFFICIAL_CATALOGUE", JSON.stringify({ products: all.length, complete,
    variants: all.reduce((sum, p) => sum + (p.variants?.length || 0), 0),
    exactIdentities: all.filter(p => usable(p, source)).length }));
  log("OFFICIAL_PRICE_COVERAGE", JSON.stringify(comparisonCoverage(all, source)));
  const checked = [];
  for (const name of sample) {
    // Men's and women's lines can share a prefix. Examine distinct pages
    // separately and never merge variants from two catalogues by title.
    const items = all.filter(p => clean(p.name) === name || clean(p.name).startsWith(name + " "));
    if (!items.length || items.length > 3) {
      log("OFFICIAL_ITEM", JSON.stringify({ name, candidates: items.length, result: "identity-review" }));
      continue;
    }
    for (const row of items) {
      if (!usable(row, source) || row.unsupported) {
        log("OFFICIAL_ITEM", JSON.stringify({ name, result: "identity-review" }));
        continue;
      }
      const page = await read(source, row.url, ["text/html", "application/xhtml+xml"]);
      if (page.url !== row.url) throw Error("product location changed");
      const html = page.buffer.toString("utf8");
      const proof = extract(html, row, Date.now(), true);
      const variants = resolve({ ...row, pageMrp: proof }, source).variants;
      const observation = {
        name, url: row.url, variants: variants.length, matched: proof.matches.length,
        comparisonOnly: variants.filter(v => !v.mrp && Number(v.compareAtPrice) > 0).length,
        explicit: variants.filter(v => v.mrp > 0).length, conflicts: proof.conflicts.length,
        outcome: proof.outcome, hints: hints(html),
      };
      if (name === sample[0] && clean(row.name) === target &&
          items.filter(p => clean(p.name) === target).length === 1) {
        const black = variants.filter(v => v.color === "Black" && v.size === "XS");
        const opt = black[0];
        if (black.length === 1 && proof.matches.includes(String(opt.id))) {
          const link = row.url + ".js";
          const ajax = await read(source, link, ["application/json", "application/javascript", "text/javascript"]);
          if (ajax.url !== link) throw Error("variant location changed");
          const doc = JSON.parse(ajax.buffer.toString("utf8"));
          const matches = doc.variants?.filter(v => v.id === opt.id || v.sku === opt.sku) || [];
          const item = matches[0];
          if (doc.id === row.id && matches.length === 1 && item.id === opt.id &&
              item.sku === opt.sku && item.price === hundredths(opt.sourcePrice, "price", 1e10) &&
              typeof item.available === "boolean" && Array.isArray(item.options) &&
              item.options.length === 2 && item.options.length === row.optionNames?.length &&
              row.optionNames.includes("size") && row.optionNames.some(n => /^colou?r$/.test(n)) &&
              item.options.every((o,i) => o === (row.optionNames[i] === "size" ? "XS" : "Black")) &&
              [doc, item].every(x => [x.currency, x.currencyCode, x.priceCurrency]
                .every(c => !c || c === "INR")) &&
              !row.conditionalPrice && !opt.conditionalPrice) {
            observation.blackXS = { variant: opt.id, inStock: item.available === true,
              hasMrp: opt.mrp > 0, retailPaise: quote({
                currency: "INR", priceMode: "smart99", sourcePrice: opt.sourcePrice,
              }).sellingPaise };
          }
        }
      }
      checked.push(observation);
      log("OFFICIAL_ITEM", JSON.stringify(observation));
    }
  }
  return checked;
}
module.exports = { hints, audit, comparisonCoverage };
