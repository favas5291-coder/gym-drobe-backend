"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { report } = require("../utils/partner/evidenceLog");
const { extract } = require("../utils/partner/pageMrp");
const { normalize, index } = require("../utils/partner/mrpFeed");
const { Listing, Connection, Job, Audit } = require("../models/PartnerImport");
const pricingRoutes = require("../routes/pricingRoutes");

const now = Date.now() - 2000;
const origin = "https://partner.example";
const source = { origin, currency: "INR", platform: "shopify", repairEnabled: true };
const policy = {
  id: "0d0423c0-ca06-4a63-bb60-b1b379daeb71",
  evidence: "SECRET notes", scope: "all", mode: "feed", until: now + 86400000,
  confirmedAt: now - 2000, location: "https://private.example/SECRET",
};
function fixture() {
  const url = origin + "/products/leggings";
  const raw = {
    id: 12, currency: "INR", url, inventoryUrl: "/products/leggings.json",
    variants: ["XS", "S"].map((size, i) => ({
      size, color: "Black", sku: "BLACK-" + size, id: 25 + i,
      sourcePrice: 599, compareAtPrice: 899, supplierCost: 485,
    })),
  };
  const link = url + "?variant=25";
  const product = {
    "@type": "Product", sku: "BLACK-XS", url: link,
    offers: { "@type": "Offer", url: link, price: 599, priceCurrency: "INR", mrp: 799 },
  };
  raw.pageMrp = extract('<script type="application/ld+json">' +
    JSON.stringify(product) + '</script>', raw, now);
  return { source: raw, canonical: url, externalId: "12", lastVerified: new Date(now + 1500) };
}

test("read-only evidence reports only exact, live official variant proofs", () => {
  const row = fixture();
  const original = structuredClone(row);
  const { options } = report(row, source, now);
  assert.deepEqual(row, original);
  assert.deepEqual(options[0], {
    productId: "12", variantId: "25", sku: "BLACK-XS", size: "XS", color: "Black",
    evidenceType: "Official variant page", evidenceReference: row.source.pageMrp.key,
    evidenceURL: row.canonical + "?variant=25", verificationStatus: "verified",
    verifiedMRPPaise: 79900, verifiedAt: new Date(now).toISOString(),
    expiresAt: new Date(row.source.pageMrp.expires).toISOString(),
    lastCheckedAt: new Date(now).toISOString(),
  });
  assert.equal(options[1].verificationStatus, "missing");
  assert.equal(options[1].verifiedMRPPaise, null);
  const expired = report(row, source, row.source.pageMrp.expires).options[0];
  assert.equal(expired.verificationStatus, "expired");
  assert.equal(expired.verifiedMRPPaise, null);
  assert.equal(expired.evidenceURL, null);
  row.source.pageMrp.conflicts = ["25"];
  assert.equal(report(row, source, now).options[0].verificationStatus, "conflict");
});

test("reject mismatched pages, ambiguous option identity and stale catalogue records", () => {
  for (const mutate of [
    row => row.source.variants[1].sku = "BLACK-XS",
    row => row.source.variants[0].sourcePrice = 600,
    row => row.source.url += "?token=SECRET",
    row => row.source.url = "https://SECRET@example.org/products/leggings",
    row => row.source.url = "https://another.example/products/leggings",
    row => row.externalId = "13",
    row => row.verificationError = "SECRET",
  ]) {
    const row = fixture();
    mutate(row);
    const data = report(row, source, now);
    assert.doesNotMatch(JSON.stringify(data), /SECRET|supplierCost|sourcePrice/);
    assert.equal(data.options[0].verifiedMRPPaise, null);
    assert.equal(data.options[0].evidenceURL, null);
  }
});

test("saved feed reports only safe references and the shorter of book validity and approval", () => {
  const row = fixture();
  const record = normalize({ variantId: 26, mrp: "849.90" }, origin, false, "shopify");
  const c = { ...source, mrpBook: index([record]), mrpCheckedAt: new Date(now), interval: 5 };
  const draft = report(row, { ...c, mrpDraft: policy }, now);
  assert.equal(draft.options[1].verificationStatus, "missing");
  const saved = report(row, { ...c, mrpPolicy: policy }, now);
  assert.doesNotMatch(JSON.stringify(saved), /SECRET|private.example|supplierCost|sourcePrice/);
  const v = saved.options[1];
  assert.equal(v.evidenceReference, policy.id);
  assert.equal(v.evidenceType, "Supplier feed");
  assert.equal(v.evidenceURL, null);
  assert.equal(v.verifiedMRPPaise, 84990);
  assert.equal(v.expiresAt, new Date(now + 15 * 60000).toISOString());
});

test("historic uploads report unknown timestamps, exemptions never invent a ceiling", () => {
  const row = fixture();
  const uploaded = report(row, { ...source, verifiedMrps: { v_26: 899 } }, now).options[1];
  assert.equal(uploaded.verifiedMRPPaise, 89900);
  assert.equal(uploaded.evidenceReference, "v_26");
  assert.equal(uploaded.lastCheckedAt, null);
  assert.equal(uploaded.verifiedAt, null);
  const duplicate = fixture();
  duplicate.source.variants[1].id = "gid://shopify/ProductVariant/25";
  const ambiguous = report(duplicate, { ...source, verifiedMrps: { v_25: 799 } }, now);
  assert.ok(ambiguous.options.every(v => v.verificationStatus === "review" && !v.verifiedMRPPaise));
  const rule = { ...policy, mode: "exempt", scope: "products", ids: ["12"] };
  const v = report(row, { ...source, mrpPolicy: rule }, now).options[1];
  assert.equal(v.verificationStatus, "exempt");
  assert.equal(v.verifiedMRPPaise, null);
  const simple = report({ source: { id: "ITEM", mrp: "1,099", currency: "INR" } }, source, now);
  assert.equal(simple.options[0].evidenceType, "Product MRP");
  assert.equal(simple.options[0].verifiedMRPPaise, 109900);
});

test("admin route reads existing listing only, rejects invalid IDs and prevents caching", async (t) => {
  const id = "abcdef012345678901234567";
  const row = { ...fixture(), connection: "b" };
  const routes = {};
  const register = { post() {}, get(path, ...handlers) { routes[path] = handlers; } };
  pricingRoutes(register, fn => fn, message => Error(message));
  const [headers, fetch] = routes["/pricing/evidence/:listing"];
  const query = data => ({ select: () => ({ lean: async () => data }) });
  const listing = t.mock.method(Listing, "findById", () => query(row));
  t.mock.method(Connection, "findById", brand => {
    assert.equal(brand, row.connection);
    return query(source);
  });
  headers({}, { set(k, v) {
    assert.equal(k, "Cache-Control");
    assert.match(v, /no-store/);
  } }, () => {});
  await assert.rejects(fetch({ params: { listing: "bad" } }), /valid product listing/);
  assert.equal(listing.mock.callCount(), 0);
  const data = await fetch({ params: { listing: id } });
  assert.equal(data.options[0].verifiedMRPPaise, 79900);
  assert.equal(listing.mock.callCount(), 1);
});

test("pricing preview loads the fields necessary to resolve the same verified ceiling", async (t) => {
  const brand = { ...source, _id: "brand", mrpRequired: true, priceMode: "smart99" };
  const row = { ...fixture(), connection: brand._id };
  const routes = {};
  pricingRoutes({ get() {}, post(path, fn) { routes[path] = fn; } }, fn => fn, msg => Error(msg));
  t.mock.method(Connection, "find", () => ({
    sort() { return this; }, lean: async () => [brand],
  }));
  t.mock.method(Listing, "find", () => ({
    sort() { return this; }, populate() { return this; }, lean() { return this; },
    select(fields) {
      const keys = new Set(fields.split(" "));
      for (const k of Object.keys(row.source)) if (!keys.has("source." + k)) delete row.source[k];
      return this;
    },
    cursor: () => [row],
  }));
  t.mock.method(Job, "countDocuments", async () => 0);
  t.mock.method(Audit, "distinct", async () => []);
  const preview = await routes["/pricing/preview"]({
    body: { action: "apply", rule: { syncPrice: true, priceMode: "smart99" } },
  });
  assert.deepEqual(preview.rows[0].options.map(o => o.mrp), [799, null]);
});
