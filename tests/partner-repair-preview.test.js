"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { shopify } = require("../utils/partner/adapters");
const { normalized } = require("../utils/partner/product");
const projection = require("../utils/partner/repairPreview");
const { attach } = require("../utils/partner/mrpFeed");
const { MrpBook } = require("../models/PartnerImport");

const origin = "https://fixture.gymdrobe.com";
const saved = {
  platform: "shopify", repairEnabled: true, statusSales: true, currency: "INR",
  origin, supplier: "supplier", dispatchConfirmed: true, mrpRequired: true,
  autoOffers: true, priceMode: "smart99", autoPublish: true, releaseWhenReady: true,
  syncStock: true, syncPrice: true,
  cataloguePermission: { origin, supplier: "supplier", approvedAt: new Date(), showPending: true },
};
const stamp = new Date(Date.now() - 500);
function product(prices = [[1299, 1699], [1199, 1599], [1499, 1999], [1699, 2199]]) {
  return shopify({
    id: 191, title: "Test apparel", product_type: "T-shirts", vendor: "Fixture",
    handle: "test-apparel", images: [{ src: origin + "/photo.png" }],
    options: [{ name: "Size" }],
    variants: prices.map(([amount, compare], i) => ({
      id: 210 + i, option1: ["S", "M", "L", "XL"][i], sku: "F-" + i, available: true,
      price: amount.toFixed(2), compare_at_price: compare?.toFixed(2),
    })),
  }, saved);
}
function preview(raw, target = saved, row = {}) {
  const variants = raw.variants.map(() => ({}));
  projection.evidence({ source: raw, lastVerified: stamp, ...row }, raw, target, variants);
  const { fields } = normalized(raw, target);
  fields.variantPrices.forEach((field, i) => projection.price(variants[i], field));
  return variants;
}

test("each option carries its own source, Smart 99 amount and comparison, without counting list prices as MRP", () => {
  const raw = product();
  const variants = preview(raw);
  assert.deepEqual(variants.map(v => [v.option, v.source, v.price, v.comparisonPrice, v.discount]), [
    ["S", 1299, 1399, 1699, 17], ["M", 1199, 1299, 1599, 18],
    ["L", 1499, 1599, 1999, 20], ["XL", 1699, 1799, 2199, 18],
  ]);
  assert.ok(variants.every(v => v.comparisonBasis === "compare_at" &&
    v.verificationStatus === "missing" && v.mrp === null));
  raw.variants[0].regularPrice = "1799";
  const regular = preview(raw)[0];
  assert.deepEqual([regular.comparisonBasis, regular.compareAt, regular.comparisonPrice],
    ["regular", 1699, 1799]);
  const cap = product([[349]]);
  cap.description = "<li>MRP: Rs.999/- incl. of all taxes.</li>";
  const [control] = preview(cap);
  assert.deepEqual([control.price, control.comparisonPrice, control.comparisonBasis,
    control.mrp, control.discount, control.verificationStatus, control.lastCheckedAt],
  [499, 999, "mrp", 999, 50, "verified", stamp.toISOString()]);
});

test("a scoped approval reports dates and never extends to an unapproved colour or size", () => {
  const now = Date.now();
  const policy = { mode: "compare", scope: "variants", ids: ["211"],
    evidence: "Fixture only", confirmedAt: now - 1000, until: now + 60000 };
  const raw = product();
  const variants = preview(raw, { ...saved, mrpPolicy: policy });
  assert.deepEqual(variants.map(v => v.mrp), [null, 1599, null, null]);
  assert.equal(variants[1].evidenceAt, new Date(policy.confirmedAt).toISOString());
  assert.equal(variants[1].evidenceUntil, new Date(policy.until).toISOString());
  assert.equal(variants[1].lastCheckedAt, stamp.toISOString());
  policy.until = now - 1;
  assert.equal(preview(raw, { ...saved, mrpPolicy: policy })[1].mrp, null);
  const review = preview(raw, { ...saved, verifiedMrps: { p_191: 2199 } }, { externalId: "wrong" });
  assert.ok(review.every(v => !v.mrp && v.verificationStatus === "review"));
  const projected = raw.variants.map(() => ({}));
  raw.variants[2].currency = "USD";
  projection.evidence({}, raw, saved, projected);
  assert.equal(projected[2].source, null);
  assert.equal(projected[2].compareAt, null);
});

test("ambiguous Shopify ID aliases and inactive approvals cannot qualify for partial release", () => {
  const raw = product();
  const source = { ...saved, verifiedMrps: { v_210: 2199 } };
  const fields = normalized(raw, source).fields;
  const row = { product: { isActive: false, catalogueOnly: true }, publicationState: "blocked", source: raw };
  const result = { issues: [], catalogueOnly: true };
  assert.equal(projection.maySplit(row, result, source, source), true);
  for (const patch of [{ publicationHold: true }, { overrides: { price: 50 } },
    { publicationState: "excluded" }, { publicationState: "approval" }])
    assert.equal(projection.maySplit({ ...row, ...patch }, result, source, source), false);
  assert.equal(projection.maySplit(row, result, { ...source, awaitingPublication: true }, source), false);
  assert.equal(projection.maySplit(row, result, source, source, { marketplaceAccount: true }), false);
  assert.deepEqual(projection.coveredSubset(row, raw, source, fields).sizes, ["S"]);
  row.product.stock = 2;
  assert.equal(projection.coveredSubset(row, raw, source, fields), undefined);
  raw.variants[1].id = "gid://shopify/ProductVariant/210";
  assert.throws(() => normalized(raw, source), { code: "VARIANT_IDENTITY" });
});

test("current orderability follows saved identities, failures, holds and ledger, independently of a draft", () => {
  const raw = product();
  const applied = { ...saved, verifiedMrps: { v_210: 2199, v_211: 1599 } };
  const fields = normalized(raw, applied).fields;
  const row = { source: raw, publicationState: "published",
    product: { ...projection.coveredSubset({}, raw, applied, fields), isActive: true } };
  const proposed = structuredClone(raw);
  proposed.variants.reverse();
  const result = { variants: preview(proposed, { ...saved, verifiedMrps: { p_191: 2299 } }), published: true };
  const read = failure => projection.liveStatus(row, proposed, result, applied, true, failure);
  assert.deepEqual(read(), { comparisonCandidates: 2, stockedMissing: 2, verified: 2, shoppable: 2, needsReview: false });
  assert.deepEqual(result.variants.map(v => v.shoppable), [false, false, true, true]);
  assert.ok(result.variants[0].blockers.includes("Verified MRP needed"));
  row.product.availabilityOptions[0].remaining = 0;
  assert.equal(read().shoppable, 1);
  assert.ok(result.variants[3].blockers.includes("One-unit allowance reserved"));
  proposed.variants[2].sku = "replaced";
  assert.equal(read().shoppable, 1);
  assert.equal(result.variants[2].shoppable, false);
  assert.equal(read(true).shoppable, 0);
  row.publicationHold = true;
  assert.equal(read().shoppable, 0);
});

test("invalid feed timestamps and stale books cannot survive a refresh or TTL delay", async t => {
  const now = Date.now();
  const source = { ...saved, interval: 5, mrpPolicy: { id: "fixture", mode: "feed",
    scope: "all", evidence: "Fixture only", until: now + 60000, confirmedAt: now - 60000 } };
  let entry;
  t.mock.method(MrpBook, "findOne", () => ({
    select() { return this; }, session() { return this; }, lean: async () => entry,
  }));
  for (const override of [{ checkedAt: undefined }, { checkedAt: new Date(now + 60000) },
    { checkedAt: new Date(now - 15 * 60000) }, { expires: new Date(now - 1) }]) {
    entry = { _id: "fixture", job: 1, rows: [], checkedAt: new Date(now), ...override };
    source.mrpBook = new Map();
    await assert.rejects(attach(source, { failClosed: true }), /stale/);
    assert.equal(source.mrpBook, undefined);
  }
});

test("private INR feeds declare a price on the item when the connection has no default currency", () => {
  const feed = { ...saved, platform: "feed", currency: "" };
  const raw = { id: "style-1", url: "/products/style-1", currency: "INR", mrp: 1499,
    variants: ["M", "L"].map(size => ({ sku: "style-1-" + size, size, color: "Black", sourcePrice: 999 })) };
  const check = (item, source) => {
    const options = item.variants.map(() => ({}));
    projection.evidence({ source:item, externalId:item.id, canonical:origin + item.url, lastVerified:stamp },
      item, source, options);
    return options.map(o => [o.mrp, o.source]);
  };
  assert.deepEqual(check(raw,feed), [[1499,999],[1499,999]]);
  for (const [item, source] of [
    [{...raw, currency:undefined}, feed], [{...raw, currency:"USD"}, feed],
    [raw, {...feed, currency:"USD"}], [raw, {...feed, platform:"shopify"}],
    [{...raw, variants:[raw.variants[0],{...raw.variants[1],currencyCode:"USD"}]},feed],
  ]) assert.deepEqual(check(item,source), [[null,null],[null,null]]);
});
