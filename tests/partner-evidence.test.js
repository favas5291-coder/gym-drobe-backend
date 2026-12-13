"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { label, metadata, resolve } = require("../utils/partner/mrp");
const {
  decode,
  normalize,
  index,
  match,
  fetchList,
  policy,
} = require("../utils/partner/mrpFeed");
const { structured } = require("../utils/partner/adapters");
const {
  identifiers,
  candidate,
  extract,
} = require("../scripts/packageMrp.cjs");
const source = {
  origin: "https://partner.example",
  currency: "INR",
  platform: "shopify",
  _id: "test",
};
const raw = {
  id: 21,
  variants: [
    { id: 101, sku: "BLACK-XS" },
    { id: 102, sku: "BLACK-M" },
  ],
};
function read(rows) {
  const book = index(rows);
  return raw.variants.map((v) => match(book, raw, v, source.origin));
}
test("explicit manufacturer and Indian tax-inclusive declarations across catalogue formats", () => {
  for (const text of [
    "<p>M.R.P. (incl. of all taxes): &#x20b9;1,699</p>",
    "<table><tr><td>Max retail price</td><td>₹1,699</td></tr></table>",
    "M R P - INR 1699.00 (inclusive of taxes)",
    "MRP: Rs.1699/- incl. of all taxes.",
  ])
    assert.equal(label(text), 1699);
  for (const text of [
    '<span style="text-decoration:line-through">MRP: ₹1,699</span>',
    "<div hidden>MRP: ₹1,699</div>",
    "<template>MRP: ₹1,699</template>",
    "<!-- MRP: ₹1,699 -->",
    "MRP: £1,699",
    "MRP ₹1699 or less",
    "MRP ₹1699 for S",
    "List price ₹1699",
    "MRP ₹1699 to ₹1899",
  ])
    assert.equal(label(text), null);
  for (const p of [
    { metafields: { nodes: [{ key: "manufacturer_mrp", value: "1699" }] } },
    {
      maxRetailField: {
        type: "money",
        value: '{"amount":"1699","currencyCode":"INR"}',
      },
    },
    { manufacturerField: { type: "number_decimal", value: "1699" } },
    {
      additionalProperty: { propertyID: "maximum_retail_price", value: "1699" },
    },
    {
      extension_attributes: {
        custom_attributes: [{ attribute_code: "mrp", value: "1699" }],
      },
    },
  ])
    assert.equal(resolve(metadata(p), source).mrp, 1699);
  assert.throws(() =>
    resolve(
      metadata({ mrpField: { type: "money", value: "invalid" } }),
      source,
    ),
  );
  assert.throws(() =>
    resolve(
      metadata({
        additionalProperty: { name: "MRP", currency: "USD", value: 1699 },
      }),
      source,
    ),
  );
});
test("structured price components respect INR and never infer MRP from a list price or an offer window", () => {
  const read = (spec) => {
    const document = {
      "@type": "Product",
      offers: {
        price: "1599",
        priceCurrency: "INR",
        priceSpecification: [
          { price: "2999", priceType: "https://schema.org/ListPrice" },
          { price: "2199", ...spec },
        ],
      },
    };
    const [p] = structured(
      '<script type="application/ld+json">' +
        JSON.stringify(document) +
        "</script>",
      source.origin,
    );
    assert.equal(p.regularPrice, "2999");
    return resolve(p, source).mrp;
  };
  assert.equal(read({ name: "Maximum Retail Price" }), 2199);
  assert.equal(read({ priceType: "MRP" }), 2199);
  assert.equal(read({ priceType: "MSRP" }), undefined);
  assert.equal(read({ name: "MRP", validThrough: "2000-01-01" }), undefined);
  assert.equal(read({ name: "MRP", eligibleQuantity: 2 }), undefined);
  assert.throws(() => read({ name: "MRP", priceCurrency: "USD" }));
});
test("nested JSON and XML supplier feeds retain parent and variant identities", () => {
  for (const [body, type] of [
    [
      '{"products":[{"id":"21","variants":[{"id":"101","mrp":"799"},{"id":"102","sku":"BLACK-M","manufacturer_mrp":"899"}]}]}',
      "application/json",
    ],
    [
      "<products><product><id>21</id><variants><variant><id>101</id><mrp>799</mrp></variant><variant><id>102</id><manufacturer_mrp>899</manufacturer_mrp></variant></variants></product></products>",
      "text/xml",
    ],
  ]) {
    const rows = decode(Buffer.from(body), type).map((r) =>
      normalize(r, source.origin),
    );
    assert.deepEqual(read(rows), [799, 899]);
  }
  assert.throws(() =>
    normalize({ product_id: "21", size: "M", mrp: 999 }, source.origin),
  );
  assert.throws(() =>
    normalize(
      { product_id: "21", manufacturer_mrp: 799, mrp: 999 },
      source.origin,
    ),
  );
  assert.throws(() =>
    normalize(
      { variant_id: Number.MAX_SAFE_INTEGER + 1, mrp: 999 },
      source.origin,
    ),
  );
  assert.throws(() =>
    decode(
      Buffer.from(
        '{"products":[{"id":"21","variants":[{"size":"M","mrp":"899"}]}]}',
      ),
      "application/json",
    ),
  );
});
test("one malformed row blocks the exact variant, even with an uploaded product ceiling, without invalidating all prices", async () => {
  process.env.PARTNER_IMPORT_KEY = require("node:crypto")
    .randomBytes(32)
    .toString("hex");
  const p = policy(
    {
      mode: "feed",
      url: source.origin + "/list",
      scope: "all",
      evidence: "test price list 2026",
      confirm: true,
      until: new Date(Date.now() + 864000).toISOString(),
    },
    source,
    "user",
  );
  const rows = await fetchList(source, p, async () => ({
    type: "text/csv",
    buffer: Buffer.from(
      "Product ID,Variant ID,MRP\n21,101,799\n21,102,invalid",
    ),
  }));
  const book = index(rows);
  assert.equal(match(book, raw, raw.variants[0], source.origin), 799);
  assert.throws(
    () => match(book, raw, raw.variants[1], source.origin),
    /supplier row/,
  );
  const c = {
    ...source,
    mrpPolicy: p,
    mrpBook: book,
    verifiedMrps: { p_21: 999 },
  };
  assert.throws(() => resolve(raw, c), /supplier row/);
});
test("package OCR requires an exact unique variant identifier and agreement across recognition modes", async (t) => {
  const csv =
    "Product ID,Variant ID,SKU,Product,Option,MRP\np_21,v_101,BLACK-XS,Tee,XS,\n";
  const keys = identifiers(csv);
  const text = "SKU: BLACK-XS\nMRP: INR 899";
  assert.equal(candidate(text, keys).price, 899);
  assert.equal(candidate("SKU: BLACK-S\nMRP: INR 899", keys), null);
  assert.equal(candidate("SKU: BLACK-XS\nINR 899", keys), null);
  assert.equal(candidate(text + "\nSKU: BLACK-M", keys), null);
  assert.equal(
    candidate(text, identifiers(csv + "p_21,v_102,BLACK-XS,Tee,S,")),
    null,
  );
  const fs = require("node:fs/promises"),
    path = require("node:path");
  const root = await fs.mkdtemp(
    path.join(require("node:os").tmpdir(), "pack-test-"),
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filename = path.join(root, "sample.png");
  await require("sharp")({
    create: { width: 4, height: 4, channels: 3, background: "white" },
  })
    .png()
    .toFile(filename);
  assert.equal((await extract(filename, keys, () => text)).price, 899);
  assert.equal(
    await extract(filename, keys, (_, mode) =>
      mode === 6 ? text : text.replace("899", "999"),
    ),
    null,
  );
});
