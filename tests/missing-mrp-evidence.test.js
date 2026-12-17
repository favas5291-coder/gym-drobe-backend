"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Papa = require("papaparse");
const { missing } = require("../routes/supplierPriceRoutes");
const { packet } = require("../utils/partner/missingEvidence");
const feed = require("../utils/partner/mrpFeed");
const mrp = require("../utils/partner/mrp");

const source = {
  _id: "a".repeat(24),
  origin: "https://test.example",
  platform: "shopify",
  currency: "INR",
  mrpRequired: true,
  brand: "Example, Team",
};
const raw = {
  id: "41", url: source.origin + "/products/leggings",
  name: 'Travel "leggings", Fitted',
  variants: ["XS", "S", "M", "L"].map((size, index) => ({
    id: String(100 + index), sku: "SKU-" + size, color: "Lavender", size,
    sourcePrice: 1099, availability: index > 0,
  })),
};
const listing = { externalId: raw.id, source: raw, canonical: raw.url };
const decode = (csv) => feed.decode(Buffer.from(csv), "text/csv");
async function create(brand, listings, barcodes = false) {
  const report = { excluded: 0, incomplete: 0, barcodes };
  return packet(brand, await missing(brand, listings, report), report);
}

test("optional barcodes preserve text, support exact package OCR and reject edited evidence", async () => {
  const { identifiers, candidate } = require("../scripts/packageMrp.cjs");
  const product = { ...raw, barcode: "4006381333931", variants: [
    { ...raw.variants[0], gtin: "00012345600012" },
    { ...raw.variants[1], ean: "96385074" },
    { ...raw.variants[2], barcode: "036000291452" },
    raw.variants[3],
  ] };
  const listings = [{ ...listing, source: product }];
  const legacy = await create(source, listings);
  assert.equal(Object.keys(decode(legacy.csv)[0]).length, 10);
  assert.doesNotMatch(legacy.csv, /Barcode|00012345600012/);
  const result = await create(source, listings, true);
  const records = decode(result.csv);
  assert.deepEqual(records.map(r => r.Barcode), ["00012345600012", "96385074", "036000291452", ""]);
  assert.ok(records.every(r => r.MRP === ""));
  assert.match(result.draft, /leading zeros/);
  const book = identifiers(result.csv);
  assert.equal(candidate("GTIN 00012345600012\nMRP: INR 1399", book)?.row["Variant ID"], "v_100");
  assert.equal(candidate("GTIN 12345600012\nMRP: INR 1399", book), null);
  const match = record => feed.match(feed.index([feed.normalize({ ...record, MRP:"1399" },
    source.origin, false, source.platform)]), product, product.variants[0], source.origin, source.platform);
  assert.equal(match(records[0]), 1399);
  assert.throws(() => match({ ...records[0], Barcode:"12345600012" }), /Conflicting/);
});

test("barcode collisions with a verified variant, aliases and unsafe data keep only stable IDs", async () => {
  const result = await create(source, [{ ...listing, source: { ...raw, variants:[
    { ...raw.variants[0], barcode: "00012345678905" },
    { ...raw.variants[1], barcode: "=PRIVATE()" },
    { ...raw.variants[2], barcode: "4006381333931", ean: "96385074" },
    { ...raw.variants[3], barcode: "036000291453" },
    { id: "500", sku:"priced", gtin: "012345678905", mrp: 1299 },
  ] } }], true);
  assert.equal(result.count, 4);
  assert.match(result.warnings.join(" "), /barcodes omitted · 4/);
  assert.doesNotMatch(result.csv, /Barcode|PRIVATE|12345678905|4006381333931|96385074|036000291453/);
});

test("CSV round trip through supplier feed scopes evidence to one size, leaving unverified options in the next export", async () => {
  const out = await create(source, [listing]);
  assert.equal(out.count, 4);
  assert.equal(out.products, 1);
  assert.match(out.draft, /4 options/);
  assert.doesNotMatch(out.draft, /1099/);
  const decoded = decode(out.csv);
  assert.deepEqual(decoded[2], {
    Brand: source.brand, "Product ID": "p_41", "Variant ID": "v_102",
    Product: raw.name, Colour: "Lavender", Size: "M", SKU: "SKU-M",
    URL: raw.url, Currency: "INR", MRP: "",
  });
  assert.ok(decoded.every(r => feed.normalize(r, source.origin) === null));
  decoded[2].MRP = "1399";
  const completed = Papa.unparse(decoded);
  const book = feed.index(decode(completed)
    .map(r => feed.normalize(r, source.origin, false, source.platform))
    .filter(Boolean));
  const approved = {
    ...source, mrpBook: book,
    mrpPolicy: { mode: "feed", scope: "all", evidence: "Fixture",
      confirmedAt: Date.now() - 100, until: Date.now() + 60000 },
  };
  assert.deepEqual(mrp.resolve(raw, approved).variants.map(v => v.mrp),
    [undefined, undefined, 1399, undefined]);
  const updated = await create(approved, [listing]);
  assert.deepEqual(decode(updated.csv).map(v => v.Size), ["XS", "S", "L"]);
  const expired = { ...approved, mrpPolicy: { ...approved.mrpPolicy, until: 1 } };
  assert.equal((await create(expired, [listing])).count, 4);
});

test("duplicate Shopify aliases, partial records and unsafe cells stay out of supplier files", async () => {
  const out = await create(source, [
    { ...listing, canonical: raw.url + "?token=PRIVATE#secret", source: {
      ...raw, name: "=BAD()", supplierCost: 999, variants: [
        raw.variants[0], { ...raw.variants[1], sku: "=BAD()" }, raw.variants[2],
        { ...raw.variants[3], mrp: 1599 },
      ],
    } },
    { externalId: "42", overrides: { unpublish: true }, source: {
      variants: [{ id: "gid://shopify/ProductVariant/100", mrp: 1300 }],
    } },
    { externalId: "43", source: { variants: [] } },
    { externalId: "44", publicationState: "excluded", source: { id: "44" } },
  ]);
  assert.equal(out.count, 1);
  assert.equal(out.excluded, 2);
  assert.equal(out.warnings.length, 3);
  assert.doesNotMatch(out.csv, /PRIVATE|secret|999|1599|1300/);
  assert.equal(decode(out.csv)[0].Product, "'=BAD()");
  assert.equal(decode(out.csv)[0].Size, "M");
});

test("no request is prepared for exempt or fully priced brands", async () => {
  for (const changes of [
    { mrpRequired: false },
    { verifiedMrps: { p_41: 1699 } },
    { mrpPolicy: { mode: "exempt", scope: "products", ids: ["41"],
      evidence: "Fixture", confirmedAt: Date.now() - 1, until: Date.now() + 60000 } },
  ]) {
    const out = await create({ ...source, ...changes }, [listing]);
    assert.equal(out.count, 0);
    assert.equal(out.draft, "");
    assert.deepEqual(decode(out.csv), []);
  }
});

test("evidence downloads use the existing authenticated admin route and active brand policy", async (t) => {
  const { Connection, Listing } = require("../models/PartnerImport");
  const User = require("../models/User");
  const jwt = require("jsonwebtoken");
  process.env.JWT_SECRET = "synthetic-fixture";
  t.after(() => { delete process.env.JWT_SECRET; });
  const user = { _id: "b".repeat(24), role: "customer" };
  t.mock.method(jwt, "verify", () => ({ userId: user._id }));
  t.mock.method(User, "findById", () => ({ select: () => user }));
  const read = t.mock.method(Connection, "findById", id => ({
    lean: () => id === source._id ? { ...source, mrpDraft: {
      mode: "exempt", scope: "products", ids: ["41"], evidence: "Draft only",
      confirmedAt: Date.now() - 100, until: Date.now() + 60000,
    } } : null,
  }));
  t.mock.method(Listing, "find", (query) => {
    assert.deepEqual(query, { connection: source._id });
    return {
      select() { return this; }, sort() { return this; }, lean() { return this; },
      cursor() { return [{ ...listing, source: { ...raw, variants: [
        { ...raw.variants[0], barcode: "00012345600012" }, ...raw.variants.slice(1),
      ] } }]; },
    };
  });
  const router = require("../routes/partnerRoutes").router();
  const request = (headers = {}, query = {}) => new Promise((resolve, reject) => {
    const req = { url: "/supplier-request/" + source._id + "/missing-evidence", method: "GET", headers, query };
    const res = {
      code: 200, status(n) { this.code = n; return this; },
      set(name, val) { this[name] = val; return this; },
      json(data) { resolve({ code: this.code, cache: this["Cache-Control"], data }); },
    };
    router.handle(req, res, (e) => reject(e || Error("Missing route")));
  });
  const auth = { authorization: "Bearer controlled-token" };
  assert.equal((await request()).code, 401);
  assert.equal((await request(auth)).code, 403);
  assert.equal(read.mock.callCount(), 0);
  user.role = "admin";
  const result = await request(auth);
  assert.equal(result.code, 200);
  assert.equal(result.cache, "private, no-store");
  assert.equal(result.data.count, 4);
  assert.equal(result.data.success, true);
  assert.doesNotMatch(result.data.csv, /Barcode/);
  const enriched = await request(auth, { barcodes: "1" });
  assert.equal(enriched.cache, "private, no-store");
  assert.equal(decode(enriched.data.csv)[0].Barcode, "00012345600012");
});

test("published subsets retain the entire missing variant scope and separate conflicts from omissions", async () => {
  const out = await create({ ...source, verifiedMrps: { v_102: 1399 } }, [{
    ...listing, publicationState: "published", mrpMissing: false,
    applied: { variantPrices: [{ color: "Lavender", size: "M" }] },
    source: { ...raw, pageMrp: { conflicts: ["101"] } },
  }]);
  assert.deepEqual(decode(out.csv).map(v => v.Size), ["XS", "L"]);
  assert.equal(out.excluded, 1);
  assert.equal(out.products, 1);

  const partial = await create({ ...source, lastError: "private diagnostic" }, [{
    ...listing, prepared: { raw: { ...raw, variants: raw.variants.slice(0, 2) } },
  }]);
  assert.equal(partial.count, 2);
  assert.match(partial.warnings.join(" "), /complete option list/);
  assert.doesNotMatch(JSON.stringify(partial), /private diagnostic/);
});

test("simple non-Shopify products keep their exact parent identifier and empty variant key", async () => {
  const brand = { ...source, platform: "woocommerce" };
  const item = { id: "41", name: "Bottle", url: raw.url, sku: "WATER-41" };
  const out = await create(brand, [{ ...listing, source: item }]);
  const [record] = decode(out.csv);
  assert.equal(record["Variant ID"], "");
  const price = feed.normalize({ ...record, MRP: "999" }, brand.origin, false, brand.platform);
  assert.equal(feed.match(feed.index([price]), item, item, brand.origin, brand.platform), 999);
});

test("shared request is blank, round-trips and excludes partly priced and ambiguous listings", async () => {
  const data = await create(source, [listing]);
  assert.equal(data.groupRequest.count, 1);
  const [record] = decode(data.groupRequest.csv);
  assert.equal(record["MRP for all variants (INR)"], "");
  assert.equal(feed.normalize(record, source.origin, false, source.platform), null);
  const approved = feed.normalize({...record, "MRP for all variants (INR)": "1599"}, source.origin, false, source.platform);
  for (const v of raw.variants)
    assert.equal(feed.match(feed.index([approved]), raw, v, source.origin, source.platform), 1599);
  assert.equal((await create({...source, verifiedMrps:{v_100:1399}},[listing])).groupRequest, undefined);
  assert.equal((await create(source,[listing,listing])).groupRequest, undefined);
  assert.equal((await create(source,[{...listing, source:{...raw, variants:raw.variants.slice(0,1)}}])).groupRequest, undefined);
});
