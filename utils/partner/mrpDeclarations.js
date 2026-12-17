"use strict";

const { Parser } = require("htmlparser2");

// Fixed translations of the statutory label. Never use fuzzy matching or
// translate arbitrary marketing text into a price claim.
const localNames = [
  "अधिकतम खुदरा मूल्य", "अधिकतम खुदरा कीमत", "एमआरपी",
  "പരമാവധി ചില്ലറ വിൽപ്പന വില", "പരമാവധി ചില്ലറ വില", "എംആർപി",
  "அதிகபட்ச சில்லறை விலை",
];
// "Retail sale price" on its own can also mean a discounted selling price.
// Only accept the term when the supplier explicitly names the maximum.
const maximum = /(?:retail sale price \((?:M\.? ?R\.? ?P\.?|maximum retail price)\)|M\.? ?R\.? ?P\.?|max(?:imum)? retail price)/i;
const name = new RegExp(
  "^(?:" + maximum.source + "|एम\\. ?आर\\. ?पी\\.?|" +
  localNames.join("|") + ")(?=$|[ (₹:–-])", "iu",
);
const tax = /(?:incl\.?|inclusive) (?:of )?(?:all )?taxes\.?|सभी करों सहित|करों सहित|എല്ലാ നികുതികളും ഉൾപ്പെടെ|നികുതികൾ ഉൾപ്പെടെ|அனைத்து வரிகள் உட்பட/iu;
// Tax qualifiers can come immediately before or after the price. Never
// remove text from the middle of an amount or join two partial numbers.
const qualifier = "(?:\\( ?(?:" + tax.source + ") ?\\)|" + tax.source + ")";
const prefix = new RegExp("^" + qualifier + "(?=$|[ ₹:–-])", "iu");
const suffix = new RegExp(" " + qualifier + "$", "iu");
const fields = new Set(localNames.map(n => n.replaceAll(" ", "")));
function isField(key) {
  if (key.length > 128) return false;
  const base = key.normalize("NFC")
    .replace(/(?:inr|\((?:inr|₹)\))$/, "")
    .replace(/(?:\((?:inclusive|incl)(?:of)?(?:all)?taxes\)|(?:inclusive|incl)(?:of)?(?:all)?taxes)$/, "");
  return /^(?:mrp|max(?:imum)?retailprice|manufacturermrp|retailsaleprice\((?:mrp|maximumretailprice)\))$/.test(base) || fields.has(base);
}

// Accept one script per amount. A mix of scripts could be a bad OCR result.
// Do not normalize digits in SKUs, IDs or any other supplier fields.
const numeralSets = ["०१२३४५६७८९", "൦൧൨൩൪൫൬൭൮൯", "௦௧௨௩௪௫௬௭௮௯"];
function decimalDigits(value) {
  const first = value.match(/[०-९൦-൯௦-௯]/u);
  if (!first || /\d/.test(value)) return value;
  const digits = numeralSets.find(set => set.includes(first[0]));
  // Leave any other script in place so the strict amount parser rejects it.
  return value.replace(/[०-९൦-൯௦-௯]/gu, c => digits.includes(c) ? digits.indexOf(c) : c);
}

const inactive = new Set(["style", "template", "noscript", "iframe", "textarea", "title", "xmp", "s", "del", "strike"]);
const block = new Set(["p", "li", "div", "br", "tr", "section", "dt"]);
function concealed(tag, attrs) {
  return inactive.has(tag) || Object.hasOwn(attrs, "hidden") ||
    /^true$/i.test(attrs["aria-hidden"] || "") ||
    /line-through|display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style || "");
}
function visible(html, strict = false) {
  if (!/[<&]/.test(html)) return html;
  const text = [];
  let depth = 0, skip = 0, tableRow = 0;
  const parser = new Parser({
    onopentag(tag, attrs) {
      depth++;
      if (skip) return;
      if (tag === "script" || concealed(tag, attrs)) {
        skip = depth;
        // Do not collapse a hidden exclusion into a valid all-options label.
        text.push(strict ? "\uFFFD" : " ");
      } else {
        if (tag === "tr") tableRow = depth;
        text.push(block.has(tag) ? "\n" : " ");
      }
    },
    oncomment() { if (!skip) text.push(" "); },
    ontext(value) {
      if (!skip) text.push(tableRow && /^\s+$/.test(value) ? " " : value);
    },
    onclosetag(tag) {
      if (!skip) text.push(block.has(tag) && tag !== "dt" ? "\n" : " ");
      if (tableRow === depth) tableRow = 0;
      if (skip === depth) skip = 0;
      depth--;
    },
  });
  parser.end(html);
  return text.join("");
}

// Cheap prefilter only, never sufficient evidence by itself.
const hasMarker = html =>
  /\b(?:m\.?\s*r\.?\s*p|max(?:imum)?\s+retail\s+price)\b|अधिकतम|एम\.? ?आर|പരമാവധി|എംആർപി|அதிகபட்ச/iu.test(html);

function declaration(html) {
  if (typeof html !== "string" || !html || html.length > 200000) return null;
  if (!hasMarker(html) && !html.includes("&")) return null;
  const lines = visible(html).normalize("NFC").split(/\r?\n/)
    .map(line => line.trim().replace(/\s+/gu, " "))
    .filter(line => name.test(line));
  if (lines.length !== 1 || lines[0].length > 200) return null;
  const body = decimalDigits(lines[0].replace(name, "").trim());
  const clean = body.replace(prefix, "").replace(suffix, "").trim()
    .replace(/^\( *(INR|₹) *\) *[:–-]? *(?=\d)/i, "$1 ");
  const match = /^[:–-]? ?(?:INR|₹|Rs\.?) ?([\d,]+(?:\.\d{1,2})?) ?(?:\/-)?$/i.exec(clean);
  return match?.[1] || null;
}

// The supplier must explicitly name all variants or the complete set of
// option axes. Equal selling prices and a product-level list price cannot
// substitute for this declaration. Manufacturer panels and official
// catalogue descriptions use exactly the same vocabulary.
const optionalTax = "(?: " + qualifier + ")?";
const allOptions = new RegExp("^" + maximum.source + optionalTax +
  " (?:for all ([a-z &]+?)|\\(all ([a-z &]+)\\))" + optionalTax +
  " *[:–-] *(?=₹|INR|Rs\\.?)", "iu");
function sharedDeclaration(line, axes) {
  if (!Array.isArray(axes) || !axes.length || line.length > 200 || /[<>]/.test(line) ||
      !axes.every(axis => typeof axis === "string" && axis.trim())) return;
  const match = allOptions.exec(line);
  if (!match) return;
  const scope = (match[1] || match[2]).trim().toLowerCase();
  if (scope !== "variants") {
    const covered = scope.split(/ (?:and|&) /).map(s => s.replace("colour", "color")).sort();
    const expected = axes.map(a => a.toLowerCase().replace("colour", "color") + "s").sort();
    if (!covered.every(s => s === "colors" || s === "sizes") ||
        new Set(covered).size !== covered.length ||
        covered.join(",") !== expected.join(",")) return;
  }
  return declaration("MRP: " + line.slice(match[0].length));
}

function sharedDescription(html, axes) {
  if (typeof html !== "string" || !html || html.length > 200000 || !/\ball\b/i.test(html) ||
      (!hasMarker(html) && !html.includes("&"))) return;
  // A rich description can include promotions, accessories or exclusions.
  // Accept only a self-contained statement with no other qualifying text.
  const line = visible(html, true).normalize("NFC").trim().replace(/\s+/gu, " ");
  return sharedDeclaration(line, axes);
}

module.exports = { isField, decimalDigits, declaration, hasMarker, concealed, sharedDeclaration, sharedDescription };
