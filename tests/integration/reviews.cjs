"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const Product = require("../../models/Product");
const User = require("../../models/User");
const Order = require("../../models/Order");
const Review = require("../../models/Review");
const { Connection, Listing } = require("../../models/PartnerImport");
const { refresh, settings, Snapshot } = require("../../utils/reviewImports");

async function run() {
  const uri = process.env.GYMDROBE_TEST_MONGO_URI || "";
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/gymdrobe_fixture_[a-z\d_]+\?/.test(uri))
    throw Error("Disposable loopback MongoDB required");
  const dbName = "gymdrobe_fixture_reviews_" + crypto.randomBytes(12).toString("hex");
  await mongoose.connect(uri, { dbName });
  const app = express();
  app.use(express.json());
  app.use("/products", require("../../routes/productRoutes"));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  try {
    process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
    const ids = Array.from({ length:7 }, () => new mongoose.Types.ObjectId());
    const [product, partnerListing, connection, supplier, user, other, admin] = ids;
    const origin = "https://example.org";
    await Review.createIndexes();
    await Product.collection.insertOne({ _id:product, partnerListing, isActive:false,
      catalogueOnly:true, slug:"tee", legacyId:777 });
    await Connection.collection.insertOne({ _id:connection, origin, supplier });
    await Listing.collection.insertOne({ _id:partnerListing, connection, product, externalId:"X" });
    await User.collection.insertMany([user,other,admin].map(_id => ({ _id, name:"Jo Review", email:String(_id)+"@example.invalid",
      role:_id === admin ? "admin" : "customer", isActive:true })));
    const base = "http://127.0.0.1:" + server.address().port + "/products/";
    async function call(path = "tee/reviews", actor, method="GET", body, status=200) {
      const headers = { "Content-Type":"application/json" };
      if (actor) headers.Authorization = "Bearer " + jwt.sign({userId:String(actor)}, process.env.JWT_SECRET);
      const response = await fetch(base + path, { method, headers, body:JSON.stringify(body) });
      const result = await response.text();
      assert.equal(response.status, status, path + " " + result);
      return result.startsWith("{") ? JSON.parse(result) : result;
    }
    assert.deepEqual((await call()).reviews, []);
    const config = JSON.stringify([{ connection, supplier, origin, feed:origin+"/export",
      source:"Brand", evidence:"license", rights:"reviews", until:"2100-01-01" }]);
    process.env.GYMDROBE_REVIEW_FEEDS = config;
    const [rule] = settings();
    const payload = products => async () => ({ buffer:Buffer.from(JSON.stringify({
      origin, complete:true, products })) });
    const entry = { published:true, rating:1, comment:"Not my size.", id:"A", date:"2025-01-01" };
    await refresh(rule, payload([{ externalId:"X", reviews:[entry] }]));
    assert.equal((await call("777/reviews")).brand.rating, 1);
    process.env.GYMDROBE_REVIEW_FEEDS = "[]";
    assert.equal((await call()).brand, null);
    process.env.GYMDROBE_REVIEW_FEEDS = config;
    await Snapshot.updateMany({}, { $set:{ next:new Date(0) } });
    await refresh(rule, payload([]));
    assert.equal((await call()).brand, null);
    const path = product + "/reviews";
    const body = { rating:4, comment:"Fits nicely.", comfort:4, fit:"Small", size:"fake" };
    await call(path, user, "PUT", body, 404);
    await Product.updateOne({ _id:product }, { $set:{ isActive:true, catalogueOnly:false } });
    await call(path,user,"PUT",body,403);
    await Order.collection.insertOne({ user, status:"delivered",metadata:{demo:false},
      items:[{ product, selectedSize:"M", selectedColor:"Red" }] });
    const photo = await require("sharp")({ create:{ width:5, height:5, channels:3, background:"blue" } })
      .png().toBuffer();
    const { review } = await call(path,user,"PUT",{ ...body,photo:"data:image/png;base64,"+photo.toString("base64") });
    assert.equal(review.hasPhoto,true);
    assert.equal((await call(path + "?mine=1",user)).ownReviewId,review.id);
    assert.equal((await call(path + "/" + review.id + "/photo")).slice(0,4),"RIFF");
    assert.equal(review.size,"M");
    assert.equal(review.color,"Red");
    assert.equal(review.verified,true);
    assert.equal(review.userId,undefined);
    const action = path+"/"+review.id;
    await call(action,other,"POST",{action:"helpful"});
    assert.equal((await call(action,other,"POST",{action:"helpful"})).helpful,1);
    await call(action,other,"POST",{action:"report"});
    await call("admin/reviews/reported",other,"GET",undefined,403);
    assert.equal((await call("admin/reviews/reported",admin)).reviews.length,1);
    await call("admin/reviews/"+review.id,admin,"PUT",{hide:true});
    assert.deepEqual((await call()).reviews,[]);
    await call(action + "/photo",null,"GET",undefined,404);
    console.log("Review integration passed");
  } finally {
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch(error => {console.error(error);process.exitCode=1;});
