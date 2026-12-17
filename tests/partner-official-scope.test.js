"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { extract, enrichPrices, readCache } = require("../utils/partner/pageMrp");
const { label } = require("../utils/partner/mrp");
const { normalize } = require("../utils/partner/mrpFeed");

const source = {
  platform: "shopify", origin: "https://official-scope.example", currency: "INR",
  mrpRequired: true, syncPrice: true, interval: 5,
};
const product = () => ({
  id: 45, currency: "INR", inventoryUrl: "/products/shorts.json",
  url: source.origin + "/products/shorts", optionNames: ["size", "colour"],
  variants: ["S", "M"].map((size, i) => ({
    id: 21 + i, sku: "shorts-" + size, size, color: "Black", sourcePrice: 1049,
  })),
});

function disclosure(body = "<p>MRP: ₹2,199</p>", variants = product().variants) {
  const picker = variants.map(v => ({
    id: v.id, sku: v.sku, price: 104900, option1: v.size, option2: v.color, product_id: 45,
  }));
  return `
    <meta property="og:price:currency" content="INR">
    <link rel="canonical" href="${product().url}">
    <main><div id="ProductInfoWrapper-45-template--01__main---MainSection">
      <script data-variant-picker-variants type="application/json">${JSON.stringify(picker)}</script>
      <details><summary>Manufacturer information</summary>${body}</details>
    </div></main>`;
}
const values = [["21", 2199], ["22", 2199]];

test("tax-inclusive and local language labels only qualify in the exact manufacturer panel", () => {
  for (const [title, text] of [
    ["Manufacturer details", "MRP inclusive of all taxes: ₹2,199"],
    ["Manufacturer information", "Maximum Retail Price (Inclusive of Taxes): INR 2199"],
    ["निर्माता का विवरण", "अधिकतम खुदरा मूल्य (सभी करों सहित): ₹२,१९९"],
    ["निर्माता की जानकारी", "एम. आर. पी. ₹२,१९९"],
    ["നിർമ്മാതാവിന്റെ വിവരങ്ങൾ", "പരമാവധി ചില്ലറ വിൽപ്പന വില ₹൨,൧൯൯ (എല്ലാ നികുതികളും ഉൾപ്പെടെ)"],
    ["உற்பத்தியாளர் விவரங்கள்", "அதிகபட்ச சில்லறை விலை ₹௨,௧௯௯"],
  ]) {
    const page = disclosure("<p>" + text + "</p>").replace("Manufacturer information", title);
    assert.deepEqual(extract(page, product()).values, values);
    assert.deepEqual(extract(page.replace(title, "Other products"), product()).values, []);
    assert.deepEqual(extract(page.replace("shorts-S", "different"), product()).values, []);
  }
});

test("isolated INR labels reject ambiguous, crossed-out and conditional prices", () => {
  assert.equal(label("<tr><th>एमआरपी</th>\n<td>₹२,१९९</td></tr>"), 2199);
  assert.equal(label("<b>MRP</b><span>Rs.2199</span>"), 2199);
  for (const text of [
    "अधिकतम खुदरा मूल्य: २१९९", "एमआरपी: ₹2,१९९", "एमआरपी: ₹२,൧൯൯",
    "एमआरपी ₹२,१९९ से", "MRP: ₹2,199\nएमआरपी ₹१,९९९",
    "MRP (inclusive of taxes: ₹2,199", "MRP: ₹2199 for members",
    "MRP: ₹2 (inclusive of taxes) 199", "MRP: ₹2199 or ₹1699", "MRP: ₹2<del>0</del>199",
    "<div aria-hidden='true'><div>ignored</div>MRP: ₹2199</div>",
    "<p style='visibility: hidden'>एमआरपी ₹२,१९९</p>",
    "<template><p>MRP: ₹2,199</p></template>",
    "MRP: ₹" + "१".repeat(5000),
  ]) assert.equal(label(text), null);
  for (const hint of ["आकार S", "നിറം", "அளவு M"]) {
    const page = disclosure("<p>" + hint + "</p><p>एमआरपी: ₹२,१९९</p>");
    assert.deepEqual(extract(page, product()).values, []);
  }
});

test("supplier sheets accept explicit labels while preserving SKU, currency and conflicts", () => {
  const row = { SKU: "A-९", "अधिकतम खुदरा मूल्य": "₹२,१९९", Currency: "INR" };
  const price = normalize(row, source.origin);
  assert.equal(price.sku, row.SKU);
  assert.equal(price.mrp, 2199);
  assert.equal(normalize({ SKU: "S", "വില": 2199 }, source.origin), null);
  assert.throws(() => normalize({ ...row, Currency: "USD" }, source.origin));
  assert.throws(() => normalize({ ...row, "MRP inclusive of all taxes": 1899 }, source.origin));
});

test("native manufacturer panels require an exact product and a complete INR picker", () => {
  for (const page of [
    disclosure(),
    disclosure("<table><tr><th>Maximum retail price</th>\n<td>₹2,199</td></tr></table>"),
    disclosure("<dl><dt>MRP:</dt><dd>₹2,199</dd></dl>"),
  ]) assert.deepEqual(extract(page, product()).values, values);

  for (const page of [
    disclosure().replace("Manufacturer information", "Shipping"),
    disclosure().replace("<details>", '<details aria-hidden="true">'),
    disclosure().replace("<p>", '<p style="visibility:hidden">'),
    disclosure().replace("shorts-M", "shorts-X"),
    disclosure().replace("104900", "100000"),
    disclosure().replace('"product_id":45', '"product_id":44'),
    disclosure().replace('"product_id":45', '"currency":"USD"'),
    disclosure().replace("INR", "USD"),
    disclosure().replace("/products/shorts", "/products/other"),
    disclosure(undefined, product().variants.slice(0, 1)),
    disclosure("<p>Size S</p><p>MRP: ₹2,199</p>"),
    disclosure("<p>MRP: ₹2,199</p><details><summary>M</summary>₹1,999</details>"),
    disclosure("<p>MRP: ₹2,199</p><p>MRP: ₹2,099</p>"),
    disclosure("<p>List price: ₹2,199</p>"),
  ]) assert.deepEqual(extract(page, product()).values, []);
});

const now = Date.parse("2026-12-15T09:00:00Z");
function group(overrides, row = product()) {
  const url = row.url + "?variant=21";
  const node = {
    "@type": "ProductGroup", productGroupID: "45", url: row.url,
    hasVariant: [{
      "@type": "Product", url, sku: "shorts-S", size: "S", color: "Black",
      offers: { "@type": "Offer", price: 1049, priceCurrency: "INR", mrp: 2199, url, ...overrides },
    }],
  };
  return extract('<script type="application/ld+json">' + JSON.stringify(node) + "</script>", row, now);
}

test("schema declarations require unconditional prices in INR and matching variant GTINs", () => {
  const row = product();
  row.variants[0].barcode = "4006381333931";
  const price = { name: "अधिकतम खुदरा मूल्य", price: "२१९९", priceCurrency: "INR" };
  const offer = { gtin14: "04006381333931", mrp: undefined, priceSpecification: price };
  const result = group(offer, row);
  assert.deepEqual(result.values, [["21", 2199]]);
  assert.deepEqual(group({ ...offer, gtin13: "036000291452" }, row).conflicts, ["21"]);
  assert.deepEqual(group({ ...offer, priceSpecification: { ...price, requiresCoupon: true } }, row).values, []);
  assert.throws(() => group({ ...offer, priceSpecification: { ...price, currency: "USD" } }, row));
  assert.deepEqual(extract(disclosure().replace('"id":21', '"id":21,"barcode":"036000291452"'), row).values, []);
  row.pageMrp = result;
  assert.deepEqual([...readCache(row, source, now)], [["21", 2199]]);
  row.variants[0].barcode = "036000291452";
  assert.equal(readCache(row, source, now), undefined);
});

test("child offers must match the exact option and expire at the first deadline", () => {
  const early = "2026-12-15T10:00:00Z", late = "2026-12-15T11:00:00Z";
  const proof = group({ size: "S", colour: "Black", priceValidUntil: late, validThrough: early });
  assert.deepEqual(proof.values, [["21", 2199]]);
  assert.equal(proof.expires, Date.parse(early));
  assert.equal(group({ priceValidUntil: early, validThrough: late }).expires, Date.parse(early));
  for (const invalid of [
    { size: "M" }, { color: "White" }, { colour: "Red" }, { currency: "USD" },
    { priceValidUntil: late, validThrough: "2026-12-15T08:00:00Z" },
    { priceValidUntil: late, validThrough: "invalid" }, { validFrom: late },
  ]) {
    const rejected = group(invalid);
    assert.deepEqual(rejected.values, []);
    assert.deepEqual(rejected.matches, []);
  }
});

test("recheck older negative coverage once, keep live evidence and respect retry windows", async () => {
  const row = product();
  const old = extract("", row);
  old.manufacturerRevision = 2;
  let calls = 0;
  const read = async (_source, url) => {
    if (url.endsWith("robots.txt")) return { buffer: Buffer.from("User-agent: *\nAllow: /") };
    calls++;
    return { url, buffer: Buffer.from(disclosure()) };
  };
  const refresh = (target, pageMrp) =>
    enrichPrices(source, [target], read, new Map([["45", { pageMrp }]]));
  await refresh(product(), { ...old, retryAfter: Date.now() + 60000 });
  await refresh(product(), extract("", product()));
  assert.equal(calls, 0);
  await refresh(row, old);
  assert.equal(calls, 1);
  assert.equal(row.pageMrp.version, 2);
  assert.equal(row.pageMrp.manufacturerRevision, 3);
  assert.deepEqual(row.pageMrp.values, values);
  delete row.pageMrp.manufacturerRevision;
  await refresh(product(), row.pageMrp);
  assert.equal(calls, 1);
  assert.deepEqual([...readCache(row, source)], values);
});

test("a retail sale price must explicitly be identified as the manufacturer maximum", () => {
  assert.equal(label("Retail Sale Price (M.R.P.): ₹2,199"), 2199);
  assert.equal(label("Retail Sale Price (Maximum Retail Price) inclusive of taxes: ₹2,199"), 2199);
  assert.equal(label("Retail Sale Price: ₹2,199"), null);
  assert.equal(label("Retail Sale Price (MRP): ₹2,199 for members"), null);
  assert.equal(normalize({ SKU: "A", "Retail Sale Price": "₹2199" }, source.origin), null);
  assert.equal(normalize({ SKU: "A", "Retail Sale Price (MRP)": "₹2199" }, source.origin).mrp, 2199);
});

test("shared declarations require every option axis and each exact selling price", () => {
  const row = product();
  row.variants[1].sourcePrice = 1299;
  const page = text => disclosure("<p>" + text + "</p>").replace('104900,"option1":"M"', '129900,"option1":"M"');
  for (const text of [
    "MRP (all variants): ₹2,199",
    "Maximum Retail Price for all sizes and colours: INR 2199",
    "M.R.P. (all colors &amp; sizes): Rs.2199 incl. of all taxes",
  ]) {
    assert.deepEqual(extract(page(text), row).values, values);
    assert.deepEqual(extract(page(text), product()).values, []);
  }
  for (const text of [
    "MRP: ₹2,199", "MRP for all sizes: ₹2,199", "MRP (all colours): ₹2,199",
    "MRP (all variants): ₹2,199 except S", "MRP (all variants): ₹2,199<br>Except for M",
    "MRP (all variants): ₹2,199<del> for S</del>", "MRP (all variants): USD 2199",
    "MRP (all variants): 2199", "MRP (all variants): ₹2,199<br>MRP ₹1,499",
  ]) assert.deepEqual(extract(page(text), row).values, []);
});

// Controlled theme structure. A real catalogue can contain this information
// panel and exact offers while still lacking an explicit manufacturer price.
function detailsPage(row, declaration) {
  const offers = row.variants.map(v => ({
    "@type": "Product", sku: v.sku, url: row.url + "?variant=" + v.id,
    offers: { "@type": "Offer", price: v.sourcePrice, priceCurrency: "INR" },
  }));
  const variants = row.variants.map(v => ({
    id: v.id, sku: v.sku, price: 100 * v.sourcePrice, option1: v.size, option2: v.color,
  }));
  return `<link rel="canonical" href="${row.url}">
    <script type="application/ld+json">${JSON.stringify(offers)}</script>
    <main>
    <section id="shopify-section-template--520__main">
      <div data-product-featured='{"id":"45","isMainProduct":true,"isGrouped":false,"sectionId":"template--520__main"}'>
        <script type="application/json" class="pr_variants_json">${JSON.stringify(variants)}</script>
      </div>
    </section>
    <section id="shopify-section-template--520__product_details_9KK">
      <div id="tab-moreinformation"><div class="metafield-rich_text_field">
        <h3>Product Details</h3>
        <p><em>Product Name:</em> Training Shorts [Women's]<br>
        <em>Available Sizes:</em> S, M<br>
        <em>Country of Origin:</em> India<br>
        ${declaration}</p>
        <p><em>For a more fitted look, please check the size chart before ordering.</em></p>
      </div></div>
    </section>
    </main>`;
}

test("Shopify rich-text details require canonical identity, complete offers, matching picker and explicit scope", () => {
  const row = { ...product(), name: "Training Shorts [ Women's ]" };
  row.variants[1].sourcePrice = 1349;
  const text = "<strong>MRP (all variants):</strong> ₹2,199";
  const html = detailsPage(row, text);
  assert.deepEqual(extract(html, row).values, values);
  for (const page of [
    detailsPage(row, ""),
    detailsPage(row, "MRP: ₹2,199"),
    detailsPage(row, "Retail sale price: ₹2,199"),
    detailsPage(row, text + "<br>Size M: ₹1,699"),
    detailsPage(row, text + "<br>Except Black"),
    detailsPage(row, text + "<br>MRP: ₹1,499"),
    html.replace("<strong>", "<strong hidden>"),
    html.replace("template--520__product", "template--521__product"),
    html.replace("Training Shorts", "Other Shorts"),
    html.replace("tab-moreinformation", "tab-recommendations"),
    html.replace('href="' + row.url, 'href="' + row.url + "-other"),
    html.replace('"id":"45"', '"id":"46"'),
    html.replace('"isGrouped":false', '"isGrouped":true'),
    html.replace("134900", "134901"),
    html.replace("INR", "USD"),
    html.replace("?variant=21", "?variant=999"),
    html.replace("shorts-S", "shorts-Y"),
    html.replace('"option1":"M"', '"option1":"L"'),
    html.replace('class="pr_variants_json"', 'class="recommendations"'),
  ]) assert.deepEqual(extract(page, row).values, []);
});
