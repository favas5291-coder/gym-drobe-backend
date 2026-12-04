"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const mongoose = require("mongoose");
const Product = require("../../models/Product");
const Review = require("../../models/Review");

async function run() {
  const uri = process.env.GYMDROBE_TEST_MONGO_URI || "";
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/gymdrobe_fixture_[a-z\d_]+\?/.test(uri)) {
    throw new Error("This test requires a disposable loopback MongoDB fixture.");
  }
  const dbName = "gymdrobe_fixture_cards_" + crypto.randomBytes(12).toString("hex");
  await mongoose.connect(uri, { dbName });
  const app = express();
  app.use("/products", require("../../routes/productRoutes"));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const base = "http://127.0.0.1:" + server.address().port + "/products";
  async function read(path = "") {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    if (!path.endsWith("/reviews")) assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }
  try {
    const ids = Array.from({ length: 6 }, () => new mongoose.Types.ObjectId());
    const featured = [false, true, true, true, false, true];
    const stock = [4, 0, 3, 9, 0, 30];
    const rows = ids.map((_id, i) => ({
      _id, name: "Tee " + i, slug: "tee-" + i, sku: "QA-TEE-" + i, legacyId: 7000 + i, price: 599, stock: stock[i],
      stockStatus: stock[i] ? "in-stock" : "out-of-stock", isFeatured: featured[i], isActive: i !== 5,
      category: i % 2 ? "BAG" : "C++ [gear].*", gender: i % 2 ? "Men" : "Women",
      description: "Full detail", images: ["a.jpg", "b.jpg", "c.jpg"],
      colorImages: [{color:"Black", images:["black-a.jpg", "black-b.jpg", "black-c.jpg"]}],
      variantPrices: [{size:"M", color:"Black", customerUnitAmount:59900, mrpUnitAmount:69900, supplierAmount:30000}],
      supplier: new mongoose.Types.ObjectId(), purchaseCost: 200, marketplaceCommercial: { margin: 50 },
      reviews: [{comment:"Stale embedded review"}], rating:5, reviewCount:50,
    }));
    rows[0].isNew = true; // Older raw document, before the schema renamed this field.
    rows[2].isNewArrival = true;
    await Product.createIndexes();
    await Review.createIndexes();
    await Product.collection.insertMany(rows);
    await Review.collection.insertMany([5, 3, 3].map(rating => ({
      product:ids[2], user:new mongoose.Types.ObjectId(), name:"Test reviewer", comment:"Actual review",
      rating, createdAt:new Date(),
    })));

    const order = [2, 3, 0, 1, 4].map(i => String(ids[i]));
    const list = await read();
    assert.equal(list.products.length, 5);
    const found = [];
    let cursor = null;
    do {
      const params = new URLSearchParams({ view: "cards", limit: "2" });
      if (cursor) params.set("after", cursor);
      const body = await read("?" + params);
      assert.equal(body.view, "cards");
      assert.equal(body.total, 5);
      assert.equal(body.count, body.products.length);
      assert.ok(body.count <= 2);
      found.push(...body.products);
      cursor = body.nextCursor;
    } while (cursor && found.length <= rows.length);
    assert.equal(cursor, null);
    assert.deepEqual(found.map(card => card.id), order);
    for (const card of found) {
      const full = list.products.find(row => row.id === card.id);
      assert.equal(card.rating, full.rating);
      assert.equal(card.reviewCount, full.reviewCount);
      assert.equal(card.price, full.price);
      assert.equal(card.stock, full.stock);
      assert.deepEqual(card.images, ["a.jpg", "b.jpg"]);
      assert.deepEqual(card.colorImages[0].images, ["black-a.jpg", "black-b.jpg"]);
      assert.equal(card.variantPrices[0].customerUnitAmount, 59900);
      assert.equal(card.variantPrices[0].supplierAmount, undefined);
      for (const key of ["supplier","purchaseCost","marketplaceCommercial","reviews","description","cardRank","summary"]) {
        assert.equal(card[key], undefined, key);
      }
    }
    assert.equal(found[0].rating, 3.7);
    assert.equal(found[0].reviewCount, 3);
    assert.equal(found[1].rating, 0);
    assert.equal(found[1].reviewCount, 0);
    const category = await read("?" + new URLSearchParams({view:"cards", category:"c++ [GEAR].*", gender:"women"}));
    assert.equal(category.total, 3);
    assert.deepEqual(category.products.map(p => p.id), [2,0,4].map(i => String(ids[i])));
    assert.deepEqual((await read("?view=cards&category=not-present")).products, []);
    assert.equal((await read("?view=cards&category=not-present")).nextCursor, null);
    for (const q of ["limit=0","limit=25","after=bad","category=a,b","gender=unknown","search=tee","sort=price-low"]) {
      assert.equal((await fetch(base + "?view=cards&" + q)).status, 400, q);
    }
    for (const key of [ids[2], "tee-2", "7002"]) {
      const {product} = await read("/" + key);
      assert.equal(product.id, String(ids[2]));
      assert.equal(product.description, "Full detail");
      assert.equal(product.reviews.length, 3);
      assert.equal(product.images.length, 3);
      const details = await read("/" + key + "?view=detail");
      const { reviews, ...expected } = product;
      assert.equal(details.view, "detail");
      assert.deepEqual(details.product, expected);
      assert.equal((await read("/" + key + "/reviews")).reviews.length, 3);
    }
    assert.equal(found.find(row => row.id === String(ids[0])).isNew, true);
    assert.equal((await read("/" + ids[0] + "?view=detail")).product.isNew, true);
    const unavailable = await fetch(base + "/" + ids[5] + "?view=detail");
    assert.equal(unavailable.status, 404);
    console.log("Passed card ranking, cursors, filtered totals, literal category, private-field projection, review equivalence and three direct product identifiers.");
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
