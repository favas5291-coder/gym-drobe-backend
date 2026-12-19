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
      brand: ["Atlas", "Atlas X", "ATLAS", "Atlas + X", "atlas", "Atlas"][i],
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
    for (const [page,offset] of [[1,0],[2,2],[3,4],[999,4]]) {
      const numbered = await read("?view=cards&limit=2&page=" + page);
      assert.equal(numbered.offset, offset);
      assert.equal(numbered.total, found.length);
      assert.deepEqual(numbered.products, found.slice(offset,offset+2));
    }
    for (const card of found) {
      const full = list.products.find(row => row.id === card.id);
      assert.equal(card.rating, full.rating);
      assert.equal(full.variantPrices[0].supplierAmount, undefined);
      assert.equal(full.variantPrices[0].customerUnitAmount, 59900);
      assert.equal(full.purchaseCost, undefined);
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
    const brand = await read("?view=cards&brand=Atlas&limit=2");
    assert.equal(brand.total, 3);
    assert.deepEqual(brand.products.map(p => p.id), [2,0].map(i => String(ids[i])));
    const more = await read("?view=cards&brand=ATLAS&limit=2&after=" + brand.nextCursor);
    assert.equal(more.total, 3);
    assert.deepEqual(more.products.map(p => p.id), [String(ids[4])]);
    assert.equal(more.nextCursor, null);
    assert.equal((await read("?view=cards&brand=Atlas+%2B+X")).total, 1);
    assert.deepEqual((await read("?view=cards&category=not-present")).products, []);
    assert.equal((await read("?view=cards&category=not-present")).nextCursor, null);
    for (const q of ["limit=0","limit=25","after=bad","category=a,b","gender=unknown","search=tee","sort=price-low",
        "brand=", "brand=A&brand=B", "brand=%00", "placement=home&brand=A"]) {
      assert.equal((await fetch(base + "?view=cards&" + q)).status, 400, q);
    }
    for (const key of [ids[2], "tee-2", "7002"]) {
      const {product} = await read("/" + key);
      assert.equal(product.id, String(ids[2]));
      assert.equal(product.description, "Full detail");
      assert.equal(product.variantPrices[0].supplierAmount, undefined);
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
    // The Home rail is editorial, so an item outside the first Shop page can
    // lead it. New arrivals reserve their own four places when there are no
    // saved best sellers. Categories are distinct within each section.
    await Product.updateMany({}, { $set: { isActive: false } });
    const categories = ["T-shirt","T-shirt","T-shirt","T-shirt","T-shirt","T-shirt","T-shirt","T-shirt",
      "T-shirt","Trainers","Gym_Bag","Water-flask","Protein","Limited", "Socks","Shaker", "Towel", "Belt"];
    const gear = categories.map((category, i) => ({
      _id: new mongoose.Types.ObjectId(), slug: "gear-" + i, sku: "QA-GEAR-" + i, name: "Gear " + i, category,
      stock: 1, isActive: true, price: 225, gender: i % 2 ? "Women" : "Men",
      isNewArrival: i >= 13, createdAt: new Date(2026, 1, i + 1),
    }));
    gear[13].delivery = { available: false };
    await Product.collection.insertMany(gear);
    async function checkPlacement(placement, indexes, limit) {
      const suffix = limit ? "&limit=" + limit : "";
      const result = await read("?view=cards&placement=" + placement + suffix);
      assert.equal(result.placement, placement);
      assert.equal(result.total, 17);
      assert.equal(result.nextCursor, null);
      assert.equal(result.count, indexes.length);
      assert.deepEqual(result.products.map(row => row.id), indexes.map(i => String(gear[i]._id)));
    }
    await checkPlacement("home", [0,9,10,11,1,2,3,4]);
    await checkPlacement("home", [0,9], 2);
    await checkPlacement("categories", [0,1,9,10,11,12,14,15]);
    await Product.collection.updateOne({ _id: gear[9]._id }, { $set: { isNewArrival: true, publishedAt: new Date("2030-01-01") } });
    await checkPlacement("home", [0,10,11,12,1,2,3,4]);
    await Product.updateMany({ _id: { $in: [gear[15]._id, gear[17]._id] } }, { $set: { isBestSeller: true } });
    await checkPlacement("home", [15,17,0,1,2,3,4,5]);
    // A released allowance must work even on a product without counted units.
    await Product.collection.updateOne({ _id: gear[0]._id }, { $set: {
      stock: 0, availabilityOptions: [{ available: true, remaining: 1 }],
    } });
    await checkPlacement("home", [15,17,0,1,2,3,4,5]);
    await Product.collection.updateOne({ _id: gear[1]._id }, { $set: {
      stock: 0, availabilityOptions: [{ available: false, remaining: 1 }, { available: true, remaining: 0 }],
    } });
    const home = await read("?view=cards&placement=home");
    assert.equal(home.total, 16);
    assert.deepEqual(home.products.map(row => row.id), [15,17,0,2,3,4,5,6].map(i => String(gear[i]._id)));
    const page = await read("?view=cards&limit=24");
    const rank = i => page.products.findIndex(row => row.id === String(gear[i]._id));
    assert.ok(rank(0) >= 0 && rank(0) < rank(1) && rank(2) < rank(1) && rank(17) < rank(13));
    for (const q of ["placement=invalid","placement=home&limit=9","placement=categories&limit=13",
      "placement=home&category=BAG","placement=categories&gender=men","placement=home&after=0." + gear[0]._id]) {
      assert.equal((await fetch(base + "?view=cards&" + q)).status, 400, q);
    }
    console.log("Passed curated Home order, new-arrival reservation, best sellers, category representatives and placement caps.");
    // Preview stock and confidential calculations must stay off the wire.
    const previewId = new mongoose.Types.ObjectId();
    const until = Date.now() + 60000;
    await Product.collection.insertOne({
      ...rows[0], _id: previewId, name: "Public preview", slug: "public-preview", sku: "PREVIEW-001",
      productCode: "TEST-PREVIEW", isActive: false, catalogueOnly: true, partnerListing: new mongoose.Types.ObjectId(),
      previewStatus: { pending: "price", expires: until, retailUntil: until,
        options: [{ color: "Black", size: "M", state: "available", estimatePaise: 89900, retailPaise: 89900 }] },
    });
    const preview = (await read()).products.find(p => p.id === String(previewId));
    assert.equal(preview.previewStatus.options[0].retailPaise, 89900);
    assert.equal(preview.previewStatus.options[0].estimatePaise, undefined);
    assert.equal(preview.purchasable, false);
    assert.equal(preview.price, null);
    assert.equal(preview.stock, 0);
    assert.equal(preview.variantPrices, undefined);
    assert.equal(preview.supplier, undefined);
    assert.equal(preview.images.length, 3);
    const fromPreview = await read("?view=cards&brand=Atlas");
    assert.equal(fromPreview.products[0].purchasable, false);
    assert.equal(fromPreview.products[0].price, null);
    assert.equal(fromPreview.products[0].previewStatus.options[0].estimatePaise, undefined);
    assert.equal(fromPreview.products[0].variantPrices, undefined);
    assert.equal((await read("?view=cards&brand=Missing&page=2")).offset, 0);
    console.log("Passed card ranking, cursors, filtered totals, literal category, private-field projection, review equivalence and three direct product identifiers.");

    const scroll = Array.from({ length: 60 }, (_, i) => ({
      ...rows[0], _id: new mongoose.Types.ObjectId(), name: "Scroll " + i, sku: "SCROLL-" + i, slug: "scroll-" + i,
      brand: "Scrolling", stock: i < 48 ? 10 : 0, stockStatus: i < 48 ? "in-stock" : "out-of-stock",
    }));
    await Product.collection.insertMany(scroll);
    const path = "?view=cards&brand=Scrolling&limit=12";
    const seen = [];
    for (let i = 0; i < 5; i++) {
      const batch = await read(path + (cursor ? "&after=" + cursor : ""));
      assert.equal(batch.count, 12);
      assert.equal(batch.total, 60);
      assert.equal(Boolean(batch.nextCursor), i !== 4);
      if (i === 2) assert.deepEqual(await read(path + "&page=3"), { ...batch, offset: 24 });
      seen.push(...batch.products.map(item => item.id));
      cursor = batch.nextCursor;
    }
    assert.deepEqual(seen, scroll.map(item => String(item._id)));

    const compressed = await fetch(base + path, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(compressed.headers.get("content-encoding"), "gzip");
    assert.match(compressed.headers.get("vary"), /Accept-Encoding/i);
    assert.match(compressed.headers.get("server-timing"), /cards;dur=[\d.]+, catalogue;dur=[\d.]+, serialize;dur=[\d.]+/);
    const plain = await fetch(base + path, { headers: { "Accept-Encoding": "identity" } });
    assert.equal(plain.headers.get("content-encoding"), null);
    assert.deepEqual(await compressed.json(), await plain.json());
    assert.ok(Number(compressed.headers.get("content-length")) < Number(plain.headers.get("content-length")));

    // Both detail formats exceed the small-response threshold on rich listings.
    await Product.collection.updateOne({_id:scroll[0]._id}, {$set:{
      description:"Soft stretch fabric with reinforced seams. ".repeat(30),
    }});
    for (const [label,endpoint] of [["catalogue",""], ["cards",path],
        ["detail","/"+scroll[0]._id+"?view=detail"], ["legacy","/"+scroll[0]._id]]) {
      const encoded = await fetch(base+endpoint,{headers:{"Accept-Encoding":"br"}});
      assert.equal(encoded.headers.get("content-encoding"),"br");
      assert.equal(encoded.headers.get("cache-control"),"no-store");
      const reference = await fetch(base+endpoint,{headers:{"Accept-Encoding":"identity"}});
      const text = await reference.text();
      assert.equal(await encoded.text(),text);
      const size = Number(encoded.headers.get("content-length"));
      assert(size>0 && size<Buffer.byteLength(text));
      const oldBytes = endpoint === "" || endpoint === path
        ? require("node:zlib").gzipSync(text,{level:1}).length : Buffer.byteLength(text);
      console.log(label, "previous bytes", oldBytes, "Brotli bytes", size);
    }

    // An identical request must observe reservations and withdrawals immediately.
    await Product.collection.updateOne({ _id: scroll[0]._id }, { $set: {
      stock: 0, availabilityOptions: [{ available: true, remaining: 0 }],
    } });
    assert.equal((await read(path)).products[0].id, seen[1]);
    await Product.collection.updateOne({ _id: scroll[0]._id }, { $set: {
      "availabilityOptions.0.remaining": 1, price: 799,
    } });
    const restored = await read(path);
    assert.equal(restored.products[0].id, seen[0]);
    assert.equal(restored.products[0].price, 799);
    await Product.collection.updateOne({ _id: scroll[0]._id }, { $set: { isActive: false } });
    const changed = await read(path);
    assert.equal(changed.total, 59);
    assert.equal(changed.products[0].id, seen[1]);
    console.log("Passed five distinct batches, offset continuation, gzip equivalence, source privacy and fresh availability.");
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
