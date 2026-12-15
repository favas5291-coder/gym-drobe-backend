"use strict";
// Run via PARTNER_TEST_PORT=... node scripts/qa/drift-checkout.cjs --lavender.
// All declarations here are fictitious test inputs on the disposable database.
const assert = require("node:assert/strict");
let html = "<html></html>";
const page = () => html;
function sample(origin, id) {
  const ids = [46202429636655, 46202429669423, 46202429702191, 46202429734959];
  return {
    id, title: "Easy Move Leggings", handle: "easy-move-leggings", vendor: "Fixture",
    product_type: "Leggings", options: [{ name: "Color" }, { name: "Size" }],
    images: [{ src: origin + "/lavender.jpg" }],
    variants: ["XS", "S", "M", "L"].map((size, i) => ({
      id: ids[i], product_id: id, sku: "EML229210" + (i + 1), option1: "Lavender",
      option2: size, available: true, price: "1099.00", price_currency: "INR",
    })),
  };
}
async function verify({ item, sync, publicDetail, post, shippingAddress, product }) {
  const first = await sync();
  const id = String(first.product);
  const quote = selectedSize => post("/checkout/quote", {
    paymentMethod: "razorpay", deliveryMethod: "standard", shippingAddress,
    items: [{ id, selectedColor: "Lavender", selectedSize, quantity: 1 }],
  });
  const blocked = async size => {
    const response = await quote(size);
    assert.ok([400, 404, 409].includes(response.status), JSON.stringify(response));
  };
  const declaration = (mrp, extra = {}) => {
    const url = "?variant=46202429702191";
    return { "@type": "Product", url, sku: "EML2292103", color: "Lavender", size: "M",
      offers: { "@type": "Offer", url, price: 1099, priceCurrency: "INR", mrp, ...extra } };
  };
  function update(label, ...nodes) {
    item.body_html = "<p>Fixture disclosure " + label + "</p>";
    html = '<script type="application/ld+json">' + JSON.stringify(nodes) + "</script>";
  }
  const paused = async row => {
    assert.equal(product().isActive, false);
    assert.equal(row.publicationState, "blocked");
    await blocked("M");
  };
  assert.equal(first.problem, "A verified MRP is missing.");
  assert.equal(first.source.pageMrp.outcome, "missing");
  assert.equal((await publicDetail()).purchasable, false);
  await paused(first);
  const unchanged = await sync({ activatedVariants: 0 });
  assert.equal(unchanged.source.pageMrp.checkedAt, first.source.pageMrp.checkedAt);
  for (const [label, ...nodes] of [
    ["expired", declaration(1199, { priceValidUntil: "2001-01-01" })],
    ["wrong SKU", { ...declaration(1199), sku: "EML2292102" }],
    ["conflicting", declaration(1199), declaration(1499)],
    ["insufficient", declaration(1198)],
  ]) {
    update(label, ...nodes);
    const row = await sync();
    await paused(row);
    console.log("PASS", label, row.problem);
  }
  // A known ceiling below the selling price withdraws the listing. Return
  // to the public, approved MRP-pending state shown in the importer.
  assert.equal(product().catalogueOnly, false);
  update("pending");
  await paused(await sync());
  assert.equal(product().catalogueOnly, true);
  update("valid", declaration(1199));
  const active = async options => {
    const row = await sync(options);
    assert.equal(row.source.variants.length, 4);
    assert.equal(row.mrpMissing, true); // siblings still need evidence
    assert.equal(row.publicationState, "published", row.problem);
    assert.deepEqual(row.source.pageMrp.values, [["46202429702191", 1199]]);
    const detail = await publicDetail();
    assert.equal(detail.price, 1199);
    assert.deepEqual(detail.sizes, ["M"]);
    assert.deepEqual(detail.colors, ["Lavender"]);
    const checked = await quote("M");
    assert.equal(checked.status, 200, JSON.stringify(checked));
    assert.equal(checked.quote.items[0].price, 1199);
    return row;
  };
  const initial = await active({ activatedVariants: 1 });
  for (const size of ["XS", "S", "L"]) await blocked(size);
  for (const options of [{ activatedVariants: 0 }, undefined])
    assert.equal((await active(options)).source.pageMrp.checkedAt, initial.source.pageMrp.checkedAt);
  console.log("PASS activation restored Lavender M alone at INR 1199, skipped new products and avoided duplicate work.");
  const low = declaration(1099);
  low.url = low.offers.url = "?variant=46202429734959";
  low.sku = "EML2292104";
  low.size = "L";
  update("separate ceiling for L", declaration(1199), low);
  const mixed = await sync();
  assert.equal(mixed.publicationState, "published", mixed.problem);
  assert.deepEqual(product().sizes, ["M"]);
  assert.equal((await quote("M")).status, 200);
  await blocked("L");
  console.log("PASS a lower ceiling on L blocks L without suspending M.");
  update("conflict after purchase eligibility", declaration(1199), declaration(1499));
  await blocked("M");
  await paused(await sync());
  update("corrected", declaration(1199));
  await active();
  console.log("PASS conflicting evidence revoked the option and corrected evidence restored it.");
}
module.exports = { sample, page, verify };
