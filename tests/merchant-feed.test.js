"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { spawnSync } = require("node:child_process");
const { review, build } = require("../scripts/merchant-feed.cjs");

process.env.SITE_URL = "https://www.gymdrobe.com";
const now = Date.parse("2026-01-05T00:00:00.000Z");
function fixture() {
  return {
    capturedAt: new Date(now).toISOString(),
    products: [{
      _id: "abcde1234567890123456789",
      name: "Training & Running Tee", description: "Test <b>shirt</b> for running & training.",
      brand: "Fixture", category: "Apparel", stock: 2, isActive: true,
      fulfillment: { stockSource: "gymdrobe", dispatchBy: "gymdrobe",
        preparationDaysMin: 1, preparationDaysMax: 2 },
      delivery: { available: true }, returnsEligible: "yes", returnWindowDays: 7,
      price: 1250, discount: 10, sizes: ["M", "L"], colors: ["Deep Green"],
      variants: { "Deep Green": { M: 2, L: 0 } },
      image: "https://cdn.gymdrobe.com/example-tee.png?v=1234&width=900",
      supplier: "DO-NOT-EXPORT", purchaseCost: "DO-NOT-EXPORT", reviews: ["DO-NOT-EXPORT"],
    }],
  };
}
function approved(snapshot) {
  const manifest = review(snapshot, now);
  manifest.pricesIncludeTaxVerified = true;
  manifest.indiaShippingAndReturnsVerified = true;
  for (const entry of manifest.entries) Object.assign(entry, {
    approved: true, checkoutConfirmed: true, mediaRightsConfirmed: true,
    condition: "new", family: "apparel", gender: "unisex", age_group: "adult", mpn: "TEST-ONLY",
  });
  return manifest;
}

test("default review has no approvals or operational values and skips sold-out sizes", () => {
  const manifest = review(fixture(), now);
  assert.equal(manifest.entries.length, 1);
  assert.equal(manifest.entries[0].approved, false);
  assert.equal(manifest.entries[0].offer.size, "M");
  assert.doesNotMatch(JSON.stringify(manifest), /DO-NOT-EXPORT/);
  assert.throws(() => build(fixture(), manifest, now), /shipping/);
  manifest.pricesIncludeTaxVerified = manifest.indiaShippingAndReturnsVerified = true;
  assert.throws(() => build(fixture(), manifest, now), /No approved/);
});

test("XML uses the storefront link, variant, checkout price and free-listing exclusions", () => {
  const snapshot = fixture();
  const xml = build(snapshot, approved(snapshot), now);
  assert.match(xml, /<g:price>1125.00 INR<\/g:price>/);
  assert.match(xml, /Training &amp; Running Tee/);
  assert.match(xml, /size=M&amp;colour=Deep\+Green/);
  assert.match(xml, /v=1234&amp;width=900/);
  assert.match(xml, /<g:item_group_id>gd_abcde1234567890123456789</);
  assert.match(xml, /<g:excluded_destination>Shopping_ads/);
  assert.doesNotMatch(xml, /DO-NOT-EXPORT|<b>|<g:gtin>|size=L/);
});

test("tax-inclusive variant amount in paise wins over parent and legacy discount", () => {
  const snapshot = fixture();
  snapshot.products[0].variantPrices = [
    { color: "Deep Green", size: "M", customerUnitAmount: 90999, taxInclusive: true, mrpUnitAmount: 99999 },
  ];
  assert.match(build(snapshot, approved(snapshot), now), /<g:price>909.99 INR</);
  snapshot.products[0].variantPrices[0].mrpUnitAmount = 89999;
  assert.equal(review(snapshot, now).entries.length, 0);
});

test("holds previews, status-only, partner inventory, bad stock, shipping, returns and malformed data", () => {
  for (const override of [
    { isActive:false }, { partnerArchived:true }, { catalogueOnly:true }, { partnerListing:"private" },
    { marketplaceAccount:"private" }, { fulfillment:{ stockSource:"supplier" } },
    { availabilityOptions:[{ available:true, remaining:1 }] }, { stock:3 }, { stock:0 },
    { delivery:{ available:false } }, { returnsEligible:"unconfirmed" }, { discount:101 },
    { image:"https://cdn.gymdrobe.com/example.png?signature=private" },
    { offerUntil:now + 60000 }, { offerStarted:now + 1 }, { optionLabels:{size:"Capacity"} },
    { price:-1 }, { brand:"" }, { variants:{} }, { sizes:["s","S"] },
  ]) {
    const snapshot = fixture();
    Object.assign(snapshot.products[0], override);
    assert.equal(review(snapshot, now).entries.length, 0, JSON.stringify(override));
  }
});

test("stale, invalid or future timestamps and duplicate snapshots fail closed", () => {
  const snapshot = fixture();
  assert.throws(() => review(snapshot, now + 900001), /Refresh/);
  assert.throws(() => review(snapshot, now - 1), /Refresh/);
  assert.throws(() => review({ ...snapshot, capturedAt:"yesterday" }, now), /Refresh/);
  snapshot.products.push(snapshot.products[0]);
  assert.throws(() => review(snapshot, now), /Duplicate/);
});

test("changed product, altered review, lapsed eligibility or changed policy blocks file", () => {
  const manifest = approved(fixture());
  for (const override of [{ price:1240 }, { isActive:false }, { image:"https://cdn.gymdrobe.com/2.png" },
    { returnWindowDays:2 }, { stock:0, variants:{ "Deep Green":{ M:0, L:0 } } }]) {
    const snapshot = fixture();
    Object.assign(snapshot.products[0], override);
    assert.throws(() => build(snapshot, manifest, now), /Offer changed/);
  }
  manifest.entries[0].offer.link = "https://bad.invalid";
  assert.throws(() => build(fixture(), manifest, now), /Offer changed/);
});

test("identifier checks and explicit product, media and checkout approvals", () => {
  const snapshot = fixture();
  for (const override of [{ gtin:"12345678" }, { mpn:"" }, { gtin:"00000000" },
    { condition:"" }, { mediaRightsConfirmed:false }, { checkoutConfirmed:false },
    { gender:"" }, { family:"" }, { age_group:"" }]) {
    const manifest = approved(snapshot);
    Object.assign(manifest.entries[0], override);
    assert.throws(() => build(snapshot, manifest, now));
  }
  const manifest = approved(snapshot);
  manifest.entries.push(manifest.entries[0]);
  assert.throws(() => build(snapshot, manifest, now), /Duplicate approval/);
});

test("distinct variants group under one product and cannot reuse the same GTIN", () => {
  const snapshot = fixture();
  snapshot.products[0].variants["Deep Green"].L = 1;
  snapshot.products[0].stock = 3;
  const manifest = approved(snapshot);
  const [a,b] = manifest.entries;
  assert.equal(a.offer.item_group_id, b.offer.item_group_id);
  assert.notEqual(a.offer.id, b.offer.id);
  a.gtin = b.gtin = "4006381333931";
  assert.throws(() => build(snapshot, manifest, now), /duplicate GTIN/);
  b.gtin = "";
  assert.equal(build(snapshot, manifest, now).match(/<item>/g).length, 2);
});

test("CLI generates private reviews and refuses overwrite, submission or empty output", t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "merchant-review-"));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const script = require.resolve("../scripts/merchant-feed.cjs");
  const command = (...args) => spawnSync(process.execPath, [script,...args], { cwd:dir });
  const snapshot = fixture();
  const manifest = approved(snapshot);
  snapshot.capturedAt = new Date().toISOString();
  fs.writeFileSync(join(dir,"snapshot.json"), JSON.stringify(snapshot));
  assert.equal(command("review","snapshot.json","review.json").status, 0);
  assert.equal(command("review","snapshot.json","review.json").status, 1);
  assert.equal(command("build","snapshot.json","draft.xml","review.json").status, 1);
  assert.equal(fs.existsSync(join(dir,"draft.xml")), false);
  fs.writeFileSync(join(dir,"approved.json"), JSON.stringify(manifest));
  assert.equal(command("build","snapshot.json","draft.xml","approved.json").status, 0);
  assert.match(fs.readFileSync(join(dir,"draft.xml"),"utf8"), /<rss version=/);
  if (process.platform !== "win32") assert.equal(fs.statSync(join(dir,"draft.xml")).mode & 0o777, 0o600);
  assert.equal(command("submit","snapshot.json","other.xml").status, 1);
});
