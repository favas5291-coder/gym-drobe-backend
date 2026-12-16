"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { sourceSnapshot, productUrl } = require("../utils/partner/orderLink");
const { review, serialize } = require("../utils/partner/manualLine");
const { withAdminSourcing } = require("../utils/orderSourcing");
const Product = require("../models/Product");
const { Listing, Connection } = require("../models/PartnerImport");
const now = Date.now();
const origin = "https://official.example.org";
const product = "1234567890abcdef12345678";
const connection = { _id: "c", supplier: "s", platform: "shopify-admin", currency: "INR", origin };
const variant = { id: "gid://shopify/ProductVariant/604", sku: "PTS-S", size: "500 g",
  color: "Vanilla", stock: 6, sourcePrice: 250 };
const listing = { _id: "l", connection: "c", externalId: "42", product,
  canonical: origin + "/products/protein", lastVerified: new Date(now),
  source: { id: "42", url: "/products/protein", variants: [variant] } };
const snapshot = (row = listing, source = connection, v = variant) => ({
  manualRetail: true, connection: "c", supplier: "s", partnerListing: "l",
  sourceCheckedAt: new Date(now - 1000), variantId: v.id, sourceUnitPaise: 25000,
  sizeLabel: "Weight", colorLabel: "Flavour",
  ...sourceSnapshot(row, source, v, v.id),
});
const item = { product, selectedSize: "500 g", selectedColor: "Vanilla",
  sku: "PTS-S", brand: "Fixture", quantity: 1, price: 349 };
const line = { index: 0, status: "Awaiting purchase" };
function view(sourcing, row = listing, source = connection) {
  const order = { status: "confirmed", items: [{ ...item, sourcing }],
    payment: { status: "paid" }, pricing: { finalTotal: 349, shipping: 0 } };
  return serialize(order, line, review(order, line, row, source, now));
}

test("server snapshot retains the original Shopify selection and cost evidence", () => {
  const saved = snapshot();
  const result = view(saved);
  assert.equal(saved.sourceProductId, "42");
  assert.equal(saved.sourceSku, "PTS-S");
  assert.equal(saved.sourceOrigin, origin);
  assert.equal(saved.meeshoProductLink, listing.canonical);
  assert.equal(saved.optionUrl, listing.canonical + "?variant=604");
  assert.equal(result.sourceUrl, saved.optionUrl);
  assert.equal(result.selectedOptionConfirmed, true);
  assert.equal(result.linkSource, "snapshot");
  assert.equal(result.sourceDomain, "official.example.org");
  assert.equal(result.sizeLabel, "Weight");
  assert.equal(result.colorLabel, "Flavour");
  assert.equal(result.stock, 6);
  assert.equal(result.sourcePrice, 250);
  assert.equal(result.customerShipping, 0);
});

test("preserve a verified WooCommerce option and label unconfirmed preselection", () => {
  const source = { ...connection, platform: "woocommerce" };
  const selected = { ...variant, id: "301",
    variantUrl: listing.canonical + "?variation_id=301&attribute_pa_weight=500-g&attribute_pa_flavour=vanilla" };
  const row = { ...listing, source: { ...listing.source, variants: [selected] } };
  const result = view(snapshot(row, source, selected), row, source);
  const url = new URL(result.sourceUrl);
  assert.equal(url.searchParams.get("variation_id"), "301");
  assert.equal(url.searchParams.get("attribute_pa_weight"), "500-g");
  assert.equal(result.selectedOptionConfirmed, true);
  const unresolved = view(snapshot(listing, source), listing, source);
  assert.equal(unresolved.sourceUrl, listing.canonical);
  assert.equal(unresolved.selectedOptionConfirmed, false);
});

test("reject mismatches, blank historical links, ambiguous IDs and unsafe query data", () => {
  for (const suffix of [
    "?token=secret", "?phone=9876543210", "?address=test", "?customer=name",
    "?order_id=fixture", "?next=https://other.example.org", "?variant=604&variant=604",
    "?session=secret", "?email=person%40example.org",
  ]) assert.throws(() => productUrl(listing.canonical + suffix, origin));
  for (const url of ["/orders/123", "/cart/add", "/redirect", "/search", "https://other.example.org/item"])
    assert.throws(() => productUrl(url, origin));
  for (const fields of [
    { meeshoProductLink: "" }, { optionUrl: "" }, { sourceProductId: "43" },
    { sourceSku: "CHANGED" }, { sourceOrigin: "https://bad.example.org" },
    { optionUrl: listing.canonical + "?variant=605" }, { variantId: "missing" },
  ]) assert.equal(view({ ...snapshot(), ...fields }).sourceUrl, null);
  for (const v of [
    { ...variant, size: "1 kg" }, { ...variant, color: "Other" },
    { ...variant, variantUrl: listing.canonical + "?variant=605" },
    { ...variant, discontinued: true }, { ...variant, publicationRestricted: true },
  ]) assert.equal(view(snapshot(), { ...listing, source: { variants: [v] } }).sourceUrl, null);
  assert.equal(view(snapshot(), { ...listing,
    source: { variants: [variant, { ...variant, id: "604", size: "1 kg" }] } }).sourceUrl, null);
});

test("a moved product requires current evidence matching the immutable product and variant", () => {
  const saved = snapshot();
  const moved = { ...listing, canonical: origin + "/products/moved" };
  assert.equal(view(saved, moved).sourceUrl, null);
  moved.source = { ...listing.source, url: moved.canonical };
  const result = view(saved, moved);
  assert.equal(result.linkSource, "verified-replacement");
  assert.equal(result.sourceUrl, moved.canonical + "?variant=604");
  assert.equal(saved.meeshoProductLink, listing.canonical);
  for (const changed of [{ verificationError: true }, { lastVerified: new Date(now - 2000) }])
    assert.equal(view(saved, { ...moved, ...changed }).sourceUrl, null);
});

test("legacy fallback requires a single listing matching the original brand, SKU and options", async t => {
  const linked = { _id: product, supplier: "s", brand: "Fixture", partnerListing: "l",
    meeshoProductLink: listing.canonical };
  const row = { ...listing };
  for (const [model, value] of [[Listing, row], [Connection, connection], [Product, linked]])
    t.mock.method(model, "find", () => ({ select: () => ({ lean: async () => [value] }) }));
  const check = async original => (await withAdminSourcing(
    { items: [original] }, { items: [{ productId: product }] }, { role: "admin" },
  )).items[0].sourcing;
  assert.equal((await check(item)).meeshoProductLink, listing.canonical + "?variant=604");
  assert.equal((await check(item)).source, "current-product");
  for (const change of [{ sku: "Other" }, { selectedColor: "Other" },
    { brand: "Other" }, { marketplace: {} }, { sourcing: { meeshoProductLink: "" } }])
    assert.equal((await check({ ...item, ...change })).meeshoProductLink, "");
  row.source = { variants: [variant, variant] };
  assert.equal((await check(item)).meeshoProductLink, "");
});
