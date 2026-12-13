"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { classify, prepare } = require("../utils/partner/repair");
const { normalized } = require("../utils/partner/product");

test("Existing storefront keys and style labels are consistent across spelling, synonyms and source formatting", () => {
  const cases = [
    [
      "Compression Half Sleeves T-shirt",
      "Compression T-shirt",
      "Compression Wear",
    ],
    ["Loose OVERSIZED T -shirt", "T-Shirts", "Oversized T-shirts"],
    ["Cross Back Sports Bra Tank", "Sports Bras"],
    ["Gym Leggings", "Leggings"],
    ["Loose Fit Trackpants", "Joggers", "Track Pants"],
    ["Gym Hoodie", "Hoodies"],
    ["Cross-Training Shoes", "Gym Shoes", "Training Shoes"],
    ["Whey Protein Isolate", "Protein"],
    ["Micronized Creatine Monohydrate", "CREATINE"],
    ["Gym Bags", "BAG", "Gym Bags"],
    ["Rolltop Backpack", "BAG", "Gym Bags"],
    ["Protein Shaker Bottle", "Shaker Bottles", "Protein Shakers"],
    ["Eau de Perfume", "Grooming", "Fragrances"],
    ["Wrist Wraps", "Accessories", "Training Accessories"],
    ["Fragrance Fuel Regular Fit T-shirt", "T-Shirts"],
    ["Tight fit compression tee", "Compression T-shirt"],
    ["Running Shoes", "Gym Shoes", "Running Shoes"],
    ["Men's Shoe Bag", "BAG"],
    ["Coitonic Signature Cap", "Caps"],
    ["Fish Oil 90 caps", "Fish Oil"],
  ];
  for (const [name, category, subcategory] of cases) {
    const value = classify({ name });
    assert.equal(value.category, category, name);
    if (subcategory) assert.equal(value.subcategory, subcategory, name);
  }
});
test("Audience metadata wins over marketing copy and unrelated model descriptions", () => {
  const cases = [
    [{ gender: "Female", tags: ["for men"] }, "women"],
    [{ name: "Women's compression Tee", tags: ["for men"] }, "women"],
    [
      { name: "Classic shorts", collections: [{ title: "Men's Training" }] },
      "men",
    ],
    [{ name: "Sports Bra" }, "women"],
    [{ name: "Sports Bra", gender: "unisex" }, "unisex"],
    [{ description: "Crafted <em>for women</em> who train daily." }, "women"],
    [{ description: "This female model is wearing a size S." }, "unisex"],
    [{ name: "Orbit Tee", tags: ["men", "women"] }, "unisex"],
    [{ name: "Iron Man T-shirt" }, "unisex"],
    [{ description: "Engineered for women and men" }, "unisex"],
    [{ name: "Men’s training top", category: "Women" }, "unisex"],
  ];
  for (const [item, expected] of cases)
    assert.equal(classify(item).gender, expected, JSON.stringify(item));
});
test("Shared mappings and explicit subcategories take precedence, unknown types remain unresolved", () => {
  const raw = {
    name: "Compression tee",
    category: "Compression Fit",
    subcategory: "Team collection",
    url: "https://example.com/top",
    images: ["/top.jpg"],
    stock: 1,
    sourcePrice: 500,
    currency: "INR",
  };
  const cfg = {
    repairEnabled: true,
    priceMode: "smart99",
    origin: "https://example.com",
    currency: "INR",
    brand: "Fixture",
  };
  for (const categoryMap of [
    { "Compression Fit": "Custom Tops" },
    new Map([["Compression Fit", "Custom Tops"]]),
  ]) {
    const { fields } = normalized(raw, { ...cfg, categoryMap });
    const alias = normalized(
      { ...raw, category: "compression-FIT" },
      { ...cfg, categoryMap },
    );
    assert.equal(alias.fields.category, "Custom Tops");
    assert.equal(fields.category, "Custom Tops");
    assert.equal(fields.subcategory, "Team collection");
  }
  assert.equal(
    classify({ name: "T-shirt", category: "Local Collection" }).category,
    "Local Collection",
  );
  assert.equal(
    classify({ name: "Red", tags: ["Leggings", "Hoodie"] }).category,
    "",
  );
  assert.equal(
    classify({ name: "Trail", collections: ["Running Shoes"] }).category,
    "Gym Shoes",
  );
  assert.equal(prepare(raw, { repairEnabled: false }), raw);
});

test("Conflicting near matches never choose an arbitrary approved category", () => {
  assert.throws(
    () =>
      classify(
        { name: "Classic tee", category: "Team Top" },
        { categoryMap: { "Team-Top": "Category 1", "Team top": "Category 2" } },
      ),
    /Several approved categories/,
  );
});
