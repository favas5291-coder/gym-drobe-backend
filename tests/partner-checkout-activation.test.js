"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { shopify } = require("../utils/partner/adapters");
const { normalized } = require("../utils/partner/product");
const { verifyPartnerItems } = require("../utils/partner/checkout");
const { confirm } = require("../utils/partner/reservations");
const {
  Listing,
  Connection,
  Failure,
  Reservation,
} = require("../models/PartnerImport");
const Supplier = require("../models/Supplier");

const recheck = { status: 409, code: "SUPPLIER_RECHECK_REQUIRED" };
function fixture(t, feed = false) {
  const source = {
    origin: "https://catalogue.example",
    platform: feed ? "feed" : "shopify",
    supplier: "approved",
    statusSales: true,
    repairEnabled: true,
    dispatchConfirmed: true,
    currency: "INR",
    priceMode: "smart99",
    mrpRequired: true,
    // Synthetic manufacturer declaration, not a real supplier MRP.
    verifiedMrps: { p_123: 999 },
  };
  const physical = {
    id: 123,
    title: "Flagship Straight Fit Trackpants",
    product_type: "Joggers",
    handle: "flagship",
    vendor: "Test supplier",
    options: [{ name: "Colour" }, { name: "Size" }],
    images: [{ src: "/black.png" }],
    variants: ["S", "M", "L", "XL"].map((size, i) => ({
      id: 41 + i,
      product_id: 123,
      option1: "Black",
      option2: size,
      sku: "B-" + size,
      price: "799.00",
      price_currency: "INR",
    })),
  };
  const ajax = {
    id: 123,
    handle: "flagship",
    variants: physical.variants.map((v, i) => ({
      ...v,
      available: i >= 2,
      price: 79900,
    })),
  };
  const saved = shopify(physical, source);
  saved.variants.forEach((v, i) => {
    v.availability = ajax.variants[i].available;
    if (feed) v.stock = v.availability ? 3 : 0;
  });
  const fresh = structuredClone(saved);
  const listing = {
    connection: "connection",
    source: saved,
    externalId: "123",
    publicationState: "published",
    product: "p",
  };
  const product = {
    _id: "p",
    partnerListing: "listing",
    supplier: source.supplier,
    isActive: true,
    ...normalized(saved, source).fields,
  };
  const query = (value) => ({
    select() {
      return this;
    },
    session() {
      return this;
    },
    lean: async () => value,
  });
  t.mock.method(Listing, "findById", () => query(listing));
  t.mock.method(Connection, "findById", () => query(source));
  t.mock.method(Failure, "exists", async () => false);
  t.mock.method(Supplier, "findById", () =>
    query({
      status: "active",
      verification: { status: "verified" },
      fulfillment: { dispatchToCustomer: true },
    }),
  );
  const read = async (_, url) => ({
    buffer: Buffer.from(
      JSON.stringify(
        feed ? fresh : url.endsWith(".json") ? { product: physical } : ajax,
      ),
    ),
  });
  const line = (selectedSize, quantity = 1) => ({
    product: "p",
    price: 899,
    quantity,
    selectedSize,
    selectedColor: "Black",
  });
  const check = (...items) => verifyPartnerItems(items, [product], read);
  return { source, product, listing, ajax, physical, fresh, check, line };
}

test("Black L and XL pass with verified MRP, S and M fail, a status-only allowance cannot be ordered twice", async (t) => {
  const { check, line, source, ajax } = fixture(t);
  const xl = line("XL"),
    l = line("L");
  ajax.variants.reverse();
  const result = await check(xl, l);
  assert.equal(result.get(l).variantId, "43");
  assert.equal(result.get(xl).variantId, "44");
  assert.equal(result.get(xl).sourceUnitPaise, 79900);
  for (const size of ["S", "M"])
    await assert.rejects(check(line(size)), /out of stock/);
  await assert.rejects(check(l, l), recheck);
  for (const quantity of [0, -1, 0.5, 2]) {
    await assert.rejects(check(line("L", quantity)), recheck);
  }
  source.statusSales = false;
  await assert.rejects(check(l), recheck);
  source.statusSales = true;
  delete source.verifiedMrps;
  await assert.rejects(check(l), recheck);
  source.verifiedMrps = { p_123: 799 };
  await assert.rejects(check(l), recheck);
  source.verifiedMrps = { p_123: 999 };
  await check(l);
});

test("Shopify cannot replace current variant terms or overrule a sold-out signal at payment", async (t) => {
  const { check, line, ajax, physical } = fixture(t);
  const l = line("L");
  const original = ajax.variants[2];
  for (const change of [
    { sku: "replacement" },
    { option2: "XL" },
    { product_id: 1234 },
    { price: 89900 },
    { available: false },
  ]) {
    ajax.variants[2] = { ...original, ...change };
    await assert.rejects(check(l), recheck);
  }
  ajax.variants[2] = original;
  physical.variants[2].available = false;
  await assert.rejects(check(l), /out of stock/);
  await check(line("XL"));
  physical.variants[2].available = true;
  await check(l);
});

test("a quantity feed must retain the approved variant ID and SKU for the selected size", async (t) => {
  const { check, line, fresh } = fixture(t, true);
  const l = line("L");
  const selected = fresh.variants[2];
  fresh.variants.reverse();
  await check(l);
  for (const change of [
    { id: 45 },
    { sku: "replacement" },
    { id: null },
    { discontinued: true },
    { publicationRestricted: true },
  ]) {
    fresh.variants[1] = { ...selected, ...change };
    await assert.rejects(check(l), recheck);
  }
  fresh.variants[1] = selected;
  await check(l);
});

test("stale active flags cannot bypass removed approval, changed supplier or listing reassignment", async (t) => {
  const { check, line, source, product, listing } = fixture(t);
  const l = line("L");
  for (const [row, field, value] of [
    [source, "awaitingPublication", true],
    [listing, "publicationHold", true],
    [listing, "publicationState", "protected"],
    [listing, "product", "other"],
    [product, "supplier", "other"],
    [product, "partnerArchived", true],
    [product, "marketplaceAccount", "settlement-needs-exact-counts"],
  ]) {
    const prior = row[field];
    row[field] = value;
    await assert.rejects(check(l), recheck);
    row[field] = prior;
  }
  await check(l);
});

test("a reservation without a valid expiry must never be committed", async (t) => {
  const hold = { state: "held" };
  t.mock.method(Reservation, "find", async () => [hold]);
  const update = t.mock.method(Reservation, "updateOne", async () => ({}));
  for (const expires of [undefined, new Date(NaN), new Date(0)]) {
    hold.expires = expires;
    await assert.rejects(confirm("order"), { code: "SUPPLIER_HOLD_REQUIRED" });
  }
  assert.equal(update.mock.callCount(), 0);
});

test("only explicitly covered variants of an approved source can pass revalidation", async t => {
  const { source, product, line, check, listing } = fixture(t);
  const { verifiedOptions } = require("../utils/partner/verifiedOptions");
  Object.assign(source, {
    syncStock: true, syncPrice: true, autoPublish: true, releaseWhenReady: true,
    cataloguePermission: { origin: source.origin, supplier: source.supplier, showPending: true, approvedAt: new Date() },
    verifiedMrps: {v_43: 999},
  });
  const full = normalized(listing.source, source).fields;
  const scoped = verifiedOptions(full, source, listing.source);
  assert.deepEqual(scoped.sizes, ["L"]);
  assert.deepEqual(scoped.availabilityOptions.map(v => v.size), ["L"]);
  assert.deepEqual(scoped.variantSkus.map(v => v.sku), ["B-L"]);
  assert.equal(scoped.price, 899);
  assert.equal(full.variantPrices.length, 4);
  assert.equal(verifiedOptions(full, {...source, awaitingPublication: true}, listing.source), undefined);
  assert.equal(verifiedOptions(full, {...source, syncStock: false}, listing.source), undefined);
  assert.equal(verifiedOptions(full, {...source, reservationUrl: "/reserve"}, listing.source), undefined);
  const prior = structuredClone(full);
  prior.availabilityOptions[3].remaining = 0;
  const sold = structuredClone(full);
  Object.assign(sold.availabilityOptions[3], {available:false, remaining:0});
  assert.equal(verifiedOptions(sold, source, listing.source, prior), undefined);
  full.availabilityOptions[3].remaining = 0;
  assert.equal(verifiedOptions(full, source, listing.source), undefined);
  Object.assign(product, scoped);
  const l = line("L");
  assert.equal((await check(l)).get(l).variantId, "43");
  await assert.rejects(check(line("XL")), recheck);
  source.verifiedMrps = {v_44: 999};
  await assert.rejects(check(l), recheck);
  source.verifiedMrps = {p_123: 999};
  await assert.rejects(check(line("XL")), recheck);
});

test("zero inventory counts on sold-out sizes do not stop the verified status-only sizes at payment", async t => {
  const { line, check, physical, ajax } = fixture(t);
  physical.variants[0].inventory_quantity = 0;
  physical.variants[1].inventory_quantity = "0";
  const l = line("L");
  assert.equal((await check(l)).get(l).variantId, "43");
  // Even when the Ajax representation contradicts the explicit zero, the
  // empty size must not be available through a direct checkout request.
  ajax.variants[0].available = true;
  await assert.rejects(check(line("S")), /out of stock/);
  await assert.rejects(check(l, l), recheck);
  physical.variants[1].inventory_quantity = 3;
  await assert.rejects(check(l), recheck);
});

test("losing a sibling's MRP between syncs does not pause a separately verified active size", async t => {
  const { source, product, line, check, ajax } = fixture(t);
  Object.assign(source, {
    syncStock: true, syncPrice: true, autoPublish: true, releaseWhenReady: true,
    cataloguePermission: { origin: source.origin, supplier: source.supplier, showPending: true, approvedAt: new Date() },
    verifiedMrps: { v_43: 999 },
  });
  const l = line("L"), xl = line("XL");
  assert.equal((await check(l)).get(l).variantId, "43");
  await assert.rejects(check(xl), recheck);
  await assert.rejects(check(l, xl), recheck);
  await assert.rejects(check(l, l), recheck);
  source.syncStock = false;
  await assert.rejects(check(l), recheck);
  source.syncStock = true;
  ajax.variants[2].available = false;
  await assert.rejects(check(l), /out of stock/);
  ajax.variants[2].available = true;
  product.variantPrices[2].mrpUnitAmount = null;
  await assert.rejects(check(l), recheck);
});

test("checkout rechecks approved Ajax ceilings by variant and preserves stricter evidence", async t => {
  const { source, line, check, physical, ajax } = fixture(t);
  const l = line("L");
  delete source.verifiedMrps;
  ajax.variants.reverse();
  for (const v of ajax.variants) v.compare_at_price = 109950;
  await assert.rejects(check(l), recheck);
  source.mrpPolicy = {
    mode: "compare", scope: "products", ids: ["123"], evidence: "Synthetic supplier approval",
    confirmedAt: Date.now() - 1000, until: Date.now() + 60000,
  };
  assert.equal((await check(l)).get(l).variantId, "43");
  const live = ajax.variants.find(v => v.id === 43);
  for (const patch of [
    { compare_at_price: "109950" }, { compare_at_price: 99900.25 },
    { compare_at_price: null }, { compare_at_price: 0 }, { compare_at_price: 1e10 + 1 },
    { price_currency: "USD" }, { compare_at_price_currency: "USD" }, { membersOnly: true },
    { sku: "other" },
  ]) {
    const before = { ...live };
    Object.assign(live, patch);
    await assert.rejects(check(l), recheck);
    for (const k of Object.keys(patch)) delete live[k];
    Object.assign(live, before);
  }
  physical.variants[2].compare_at_price = "898.99";
  await assert.rejects(check(l), recheck);
  physical.variants[2].compare_at_price = "1199";
  live.compare_at_price = 89899;
  await assert.rejects(check(l), recheck);
  live.compare_at_price = 89900;
  await check(l);
  source.verifiedMrps = { v_43: 898 };
  await assert.rejects(check(l), recheck);
  delete source.verifiedMrps;
  source.mrpPolicy.until = Date.now() - 1;
  await assert.rejects(check(l), recheck);
});

test("partial Black L and Navy XL approval cannot activate the two missing cross-colour pairs", async t => {
  const { source, product, line, check, listing, ajax, physical } = fixture(t);
  const { verifiedOptions } = require("../utils/partner/verifiedOptions");
  Object.assign(source, {
    syncStock: true, syncPrice: true, autoPublish: true, releaseWhenReady: true,
    cataloguePermission: { origin: source.origin, supplier: source.supplier, showPending: true, approvedAt: new Date() },
    verifiedMrps: {v_42: 999, v_43: 999},
  });
  const labels = [["Navy", "L"], ["Navy", "XL"], ["Black", "L"], ["Black", "XL"]];
  for (const [i, [color, size]] of labels.entries()) {
    Object.assign(physical.variants[i], {option1:color, option2:size});
    Object.assign(ajax.variants[i], {option1:color, option2:size, available:true});
    Object.assign(listing.source.variants[i], {color, size, availability:true});
  }
  const full = normalized(listing.source, source).fields;
  Object.assign(product, verifiedOptions(full, source, listing.source));
  const navy = size => ({ ...line(size), selectedColor:"Navy" });
  assert.equal((await check(line("L"), navy("XL"))).size, 2);
  await assert.rejects(check(navy("L")), recheck);
  await assert.rejects(check(line("XL")), recheck);
});

test("a verified below-price ceiling cannot take a sibling off sale or grant a hidden tuple", async t => {
  const { source, product, listing, check, line } = fixture(t);
  const { verifiedOptions } = require("../utils/partner/verifiedOptions");
  Object.assign(source, {
    syncStock: true, syncPrice: true, autoPublish: true, releaseWhenReady: true,
    cataloguePermission: { origin: source.origin, supplier: source.supplier, showPending: true, approvedAt: new Date() },
    verifiedMrps: { v_43: 899, v_44: 898 },
  });
  const normalize = (c, overrides) => normalized(listing.source, c, overrides, { isolateCeilings: true });
  const { fields, withheld } = normalize(source);
  assert.match(withheld.message, /exceeds/);
  assert.equal(fields.variantPrices[3].customerUnitAmount, null);
  Object.assign(product, verifiedOptions(fields, source, listing.source));
  assert.deepEqual(product.sizes, ["L"]);
  assert.equal((await check(line("L"))).size, 1);
  await assert.rejects(check(line("XL")), recheck);
  await assert.rejects(check(line("L"), line("XL")), recheck);
  assert.throws(() => normalize(source, { price: 899 }), /exceeds/);
  for (const change of [{ syncStock: false }, { paused: true }, { statusSales: false },
    { reservationUrl: "/reserve" }, { cataloguePermission: null }]) {
    assert.throws(() => normalize({ ...source, ...change }), /exceeds/);
  }
});

test("mixed source amounts with one below-ceiling sibling charge the exact approved variant", async t => {
  const { source, product, listing, physical, ajax, line, check } = fixture(t);
  const { verifiedOptions } = require("../utils/partner/verifiedOptions");
  Object.assign(source, {
    syncStock: true, syncPrice: true, autoPublish: true, releaseWhenReady: true,
    cataloguePermission: { origin: source.origin, supplier: source.supplier, showPending: true, approvedAt: new Date() },
    verifiedMrps: { v_41: 899, v_42: 899, v_43: 1199, v_44: 898 },
  });
  physical.variants[2].price = "1099.00";
  ajax.variants[2].price = 109900;
  listing.source.variants[2].sourcePrice = "1099.00";
  const { fields, withheld } = normalized(listing.source, source, {}, { isolateCeilings: true });
  assert.match(withheld.message, /exceeds/);
  Object.assign(product, verifiedOptions(fields, source, listing.source));
  assert.deepEqual(product.sizes, ["S", "M", "L"]);
  const l = { ...line("L"), price: 1199 };
  assert.equal((await check(l)).get(l).sourceUnitPaise, 109900);
  await assert.rejects(check(line("L")), recheck);
  await assert.rejects(check(line("XL")), recheck);
  await assert.rejects(check(l, line("XL")), recheck);
  product.availabilityOptions[2].size = "XL";
  await assert.rejects(check(l), recheck);
});

test("a restricted Shopify offer stays excluded without withdrawing verified siblings", async t => {
  const { source, product, listing, physical, ajax, line, check } = fixture(t);
  const { verifiedOptions } = require("../utils/partner/verifiedOptions");
  Object.assign(source, {
    syncStock: true, syncPrice: true, autoPublish: true, releaseWhenReady: true,
    cataloguePermission: { origin: source.origin, supplier: source.supplier, showPending: true, approvedAt: new Date() },
  });
  const l = line("L"), xl = line("XL");
  for (const term of [{membersOnly:true}, {requiresCoupon:true}, {requires_selling_plan:true},
      {quantity_rule:{min:2}}, {quantity_rule:{increment:2}}]) {
    const original = ajax.variants[3];
    ajax.variants[3] = {...original, ...term};
    assert.equal((await check(l)).get(l).variantId,"43");
    await assert.rejects(check(xl), recheck);
    await assert.rejects(check(l,xl), recheck);
    ajax.variants[3] = original;
  }
  ajax.membersOnly = true;
  await assert.rejects(check(l), recheck);
  delete ajax.membersOnly;
  physical.variants[3].membersOnly = true;
  listing.source.variants[3].conditionalPrice = true;
  const raw = listing.source;
  const {fields, pricingDetails} = normalized(raw, source, {}, {isolateCeilings:true});
  assert.equal(pricingDetails[3].hold, "Unconditional price needed");
  assert.equal(fields.variantPrices[3].customerUnitAmount, null);
  const subset = verifiedOptions(fields,source,raw);
  assert.deepEqual(subset.sizes, ["S","M","L"]);
  Object.assign(product, subset);
  assert.equal((await check(l)).get(l).variantId,"43");
  await assert.rejects(check(xl),recheck);
  assert.throws(()=>normalized(raw,source),{code:"CONDITIONAL_PRICE"});
  assert.throws(()=>normalized({...raw,membersOnly:true},source,{}, {isolateCeilings:true}),{code:"CONDITIONAL_PRICE"});
  assert.throws(()=>normalized(raw,{...source,paused:true},{}, {isolateCeilings:true}),{code:"CONDITIONAL_PRICE"});
});

test("a missing uncommitted sibling does not block a still-verified exact variant during partial refresh", async t => {
  const { source, product, physical, ajax, line, check } = fixture(t);
  Object.assign(source, {
    syncStock: true, syncPrice: true, autoPublish: true, releaseWhenReady: true,
    cataloguePermission: { origin: source.origin, supplier: source.supplier, showPending: true, approvedAt: new Date() },
    verifiedMrps: {v_43:999},
  });
  physical.variants.pop();
  ajax.variants.pop();
  const l=line("L");
  assert.equal((await check(l)).get(l).variantId,"43");
  await assert.rejects(check(line("XL")), recheck);
  await assert.rejects(check(l,line("XL")), recheck);
  product.availabilityOptions[3].remaining = 0;
  await assert.rejects(check(l),recheck);
  product.availabilityOptions[3].remaining = 1;
  physical.variants[2].sku = ajax.variants[2].sku = "swapped";
  await assert.rejects(check(l),recheck);
});
