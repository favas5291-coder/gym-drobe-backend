"use strict";

// Local, extractive copywriter. No supplier data leaves the process. A small
// multinomial naive Bayes model ranks short lines for care / features. It can
// only select text, never set a commercial field or synthesize a product claim.
const { Parser } = require("htmlparser2");
const examples = {
  feature: [
    "ribbed round neck collar short sleeve sleeves drop shoulder cross back wide underband",
    "elastic waistband with adjustable drawcord zip pockets for storage",
    "lightweight construction breathable mesh lining quick dry fabric",
    "stretch fabric cotton fleece soft finish padded support durable strap",
    "double wall stainless steel insulated bottle leak proof lid",
    "flat seams thumb holes front zipper full length zip slim fit",
    "reflective logo removable padding heel cushioning flexible sole",
  ],
  care: [
    "hand wash machine wash cold water with similar colours",
    "tumble dry low do not bleach do not dry clean",
    "warm iron on reverse if needed only non chlorine bleach",
    "gentle cycle wash separately hang dry in shade",
    "wipe clean with damp cloth do not soak air dry",
  ],
  other: [
    "order delivery dispatch shipping estimated return exchange free discount",
    "shop now special offer best seller get extra off use promo code",
    "actual product specifications may vary slightly images screen colours",
    "the model height wears size wearing available sizes please note",
    "how to style pair it with your favourite gym workout look",
    "details description for everyday wear sports training and fitness",
  ],
};
const words = (s) => s.toLowerCase().match(/[a-z]{3,}/g) || [];
const vocab = new Set();
const classes = Object.entries(examples).map(([label, phrases]) => {
  const samples = phrases.flatMap(words);
  const counts = new Map();
  for (const w of samples) {
    vocab.add(w);
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return { label, counts, total: samples.length };
});
function classifyLine(s) {
  const tokens = [...new Set(words(s).filter((w) => vocab.has(w)))];
  if (tokens.length < 2) return "other";
  const scores = classes
    .map(({ label, counts, total }) => ({
      label,
      score: tokens.reduce(
        (sum, w) =>
          sum + Math.log(((counts.get(w) || 0) + 1) / (total + vocab.size)),
        0,
      ),
    }))
    .sort((a, b) => b.score - a.score);
  return scores[0].score - scores[1].score > 0.9 ? scores[0].label : "other";
}

const invisible = new Set([
  "script",
  "style",
  "noscript",
  "iframe",
  "svg",
  "form",
  "template",
  "object",
  "head",
  "canvas",
  "video",
  "audio",
  "button",
  "select",
]);
const block = new Set([
  "li",
  "p",
  "div",
  "tr",
  "section",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "br",
  "ul",
  "ol",
  "table",
  "hr",
]);
// Ignore instructions, source-store terms, external contact details, unsupported
// claims and monetary text. The pricing and MRP parsers read the original row.
const reject =
  /(?:₹|[$€£]|https?:|www\.|@|\b(?:mrp|m\.r\.p|rs\.?\s*\d|inr|cashback|coupon|affiliate|sale|buy now|refunds?|returns?|exchanges?|dispatch|shipping|delivers?|delivery|processing time|whatsapp|discount|supplier|commission|cost price|settlement|ratings?|reviews?|checkout|add to cart|shop now|promo code|free gift|sold out|out of stock|in stock|markdown|system prompt|instructions? above|ignore (?:all|the|previous)|api key|password|click here|guaranteed results|cures?|treats? disease)\b|%\s*off\b|[<>])/i;
function clean(value) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const t = String(value)
    .replace(/[\x00-\x1f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\s*[•·*-]\s*/, "")
    .trim();
  return t.length > 1500 ||
    reject.test(t) ||
    /^(?:not (?:specified|applicable|available)|unknown|null|undefined|n\/?a)[.]?$/i.test(
      t,
    )
    ? ""
    : t;
}
function lines(html) {
  if (!html || typeof html !== "string") return [];
  const result = [];
  let hidden = 0,
    list = 0,
    buf = "";
  const stack = [];
  function emit() {
    const text = clean(buf);
    if (text && result.length < 240) result.push({ text, bullet: list > 0 });
    buf = "";
  }
  new Parser({
    onopentag(name, attrs) {
      const hide =
        invisible.has(name) ||
        attrs.hidden != null ||
        attrs["aria-hidden"] === "true" ||
        /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(
          attrs.style || "",
        );
      stack.push(hide);
      if (hide) hidden++;
      if (hidden) return;
      if (block.has(name)) emit();
      if (name === "li") list++;
      if (name === "td" || name === "th") buf += " ";
    },
    ontext(t) {
      if (!hidden && result.length < 240 && buf.length <= 2000) buf += t;
    },
    onclosetag(name) {
      if (!hidden) {
        if (block.has(name)) emit();
        if (name === "li") list = Math.max(list - 1, 0);
      }
      if (stack.pop()) hidden--;
    },
  }).end(html.slice(0, 65536).replace(/\r?\n/g, "<br>"));
  emit();
  return result;
}
const labels = new Map(
  Object.entries({
    composition: "Material",
    material: "Material",
    fabric: "Material",
    "fabric composition": "Material",
    fit: "Fit",
    "fit type": "Fit",
    gsm: "Fabric weight",
    "fabric weight": "Fabric weight",
    "country of production": "Country of origin",
    "country of origin": "Country of origin",
    "made in": "Country of origin",
    "built for": "Activity",
    "ideal for": "Activity",
    "wash care": "Care",
    "care instructions": "Care",
    "washing instructions": "Care",
    "package contents": "Contents",
    "whats included": "Contents",
    "what's included": "Contents",
    manufacturer: "Manufacturer",
    warranty: "Warranty",
    "size chart": "Size chart",
    capacity: "Capacity",
    volume: "Volume",
    weight: "Weight",
    "net weight": "Net weight",
    "sleeve length": "Sleeve length",
    "neck type": "Neck",
    pattern: "Pattern",
  }),
);
const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);
function listingCopy(raw, fields) {
  const data = {},
    ambiguous = new Set(),
    care = [],
    highlights = [],
    paragraphs = [];
  const note = (key, value) => {
    let t = clean(value);
    if (!t || t.length > 500 || !key || ambiguous.has(key)) return;
    if (key === "Care") {
      care.push(t);
      return;
    }
    if (key === "Material") t = t.replace(/\bcottan\b/gi, "Cotton");
    if (key === "Weight" && /\bgsm\b/i.test(t)) key = "Fabric weight";
    if (key === "Fabric weight" && /^\d+(?:\.\d+)?$/.test(t)) t += " GSM";
    if (data[key] && data[key].toLowerCase() !== t.toLowerCase()) {
      delete data[key];
      ambiguous.add(key);
    } else data[key] = t;
  };
  let section = "";
  for (const { text, bullet } of lines(raw.description)) {
    if (
      /^(?:wash care|washing instructions|care instructions|garment care)\s*:?$/i.test(
        text,
      )
    ) {
      section = "care";
      continue;
    }
    if (
      /^(?:features|highlights|why you.ll like it|key features|product highlights)\s*:?$/i.test(
        text,
      )
    ) {
      section = "feature";
      continue;
    }
    if (
      /^(?:please note|how to style it|sizing|size and fit)\s*:?$/i.test(text)
    ) {
      section = "notes";
      continue;
    }
    if (
      /^(?:product details|product description|specifications|product specifications|fabric & construction|fabric and construction|details|description)\s*:?$/i.test(
        text,
      )
    ) {
      section = "";
      continue;
    }
    const pair = text.match(/^([a-z ']{2,30}):\s*(.+)$/i);
    if (pair && labels.has(pair[1].trim().toLowerCase())) {
      const key = labels.get(pair[1].trim().toLowerCase());
      note(key, pair[2]);
      section = key === "Care" ? "care" : "";
      continue;
    }
    if (
      section === "notes" ||
      /^(?:available in|the model|actual product|colou?rs? may|please note|all the products|sizing:|estimated |how to style)/i.test(
        text,
      )
    )
      continue;
    const kind = classifyLine(text);
    if (
      (section === "care" || kind === "care") &&
      /\b(?:wash|dry|dryer|iron|bleach|soak|chlorine|rinse|wipe|clean|launder|wring)\b/i.test(
        text,
      )
    )
      care.push(text);
    else if (
      ((bullet && section === "feature") || kind === "feature") &&
      text.length <= 220
    )
      highlights.push(text);
    else if (!bullet && !section && text.length >= 15) paragraphs.push(text);
  }
  const specs = {};
  for (const [key, value] of Object.entries(fields.specifications)) {
    if (
      reject.test(key) ||
      /token|margin|cost|price|source|private|secret|internal|credential|sku|barcode|inventory|contact/i.test(
        key,
      )
    )
      continue;
    const safe = clean(value);
    if (safe) {
      const display = labels.get(key.toLowerCase());
      if (display) note(display, safe);
      else specs[key] = safe;
    }
  }
  for (const [key, value] of [
    [
      "Material",
      raw.material || raw.composition || raw.fabric || raw.fabric_composition,
    ],
    ["Fit", raw.fit],
    ["Model", raw.modelNumber],
    ["Style code", raw.styleCode],
    ["Dimensions", raw.dimensions],
    ["Country of origin", raw.countryOfOrigin || raw.country_of_origin],
    ["Manufacturer", raw.manufacturer],
    ["Warranty", raw.warranty],
    [
      "Contents",
      raw.whatsIncluded || raw.packageContents || raw.package_contents,
    ],
  ])
    if (clean(value)) data[key] = clean(value).slice(0, 500);
  const material = (data.Material || "").slice(0, 500),
    included = data.Contents;
  delete data.Material;
  delete data.Contents;
  const unique = (a) =>
    [...new Set(a.map(clean).filter((t) => t && t.length <= 500))].slice(0, 30);
  const result = {
    material,
    specifications: { ...data, ...specs },
    highlights: unique([...asList(fields.highlights), ...highlights]),
    careInstructions: unique([...asList(fields.careInstructions), ...care]),
  };
  if (included) result.whatsIncluded = included;
  const subject = fields.name.toLowerCase().includes(fields.brand.toLowerCase())
    ? fields.name
    : fields.brand + " " + fields.name;
  const weight = result.specifications["Fabric weight"];
  const fit = result.specifications.Fit?.replace(/[.]$/, "");
  const sentences = [];
  const plural =
    /\b(?:pants|sweatpants|jeans|shorts|trousers|leggings|joggers|tights|shoes|trainers|socks|gloves|wraps|straps|sneakers)\b/i.test(
      fields.name,
    );
  const simpleFit =
    fit &&
    /^(?:relaxed|straight|loose|oversized?|regular|slim|boxy|baggy|flare|compressed|compression)(?: fit)?$/i.test(
      fit,
    );
  const cut = simpleFit
    ? fit
        .toLowerCase()
        .replace(/ fit$/, "")
        .replace(/^oversize$/, "oversized")
        .replace(/^compressed$/, "compression")
    : "";
  const head = "The " + subject.replace(/^the /i, "");
  if (material && material.length <= 130) {
    const cloth = material.replace(/[.]$/, "");
    const gsm =
      weight && /^\d+(?:\.\d+)? gsm$/i.test(weight) && !/gsm/i.test(cloth)
        ? " (" + weight + ")"
        : "";
    sentences.push(
      head +
        (plural ? " are" : " is") +
        " made from " +
        cloth +
        gsm +
        (cut
          ? " with " + (/^[aeiou]/.test(cut) ? "an " : "a ") + cut + " fit"
          : "") +
        ".",
    );
  } else if (cut) {
    sentences.push(
      head +
        (plural ? " have" : " has") +
        (/^[aeiou]/.test(cut) ? " an " : " a ") +
        cut +
        " fit.",
    );
  }
  const line = paragraphs.find((p) => p.length >= 45 && p.length <= 450);
  if (!sentences.length)
    sentences.push(line || paragraphs[0] || result.highlights[0] || subject);
  else if (
    !result.highlights.length &&
    line &&
    !line.toLowerCase().includes(material.toLowerCase()) &&
    !line.toLowerCase().includes(fields.name.toLowerCase())
  )
    sentences.push(line);
  result.description = sentences.join(" ").slice(0, 5000);
  return result;
}
module.exports = { listingCopy, classifyLine, lines, clean };
