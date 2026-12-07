"use strict";
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const Product = require("../../models/Product");
const {suggestions} = require("../../utils/publicSearch");

async function run() {
  const uri = process.env.GYMDROBE_TEST_MONGO_URI || "";
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/gymdrobe_fixture_[a-z\d_]+\?/.test(uri)) {
    throw new Error("This test uses only an isolated loopback fixture database.");
  }
  const dbName = "gymdrobe_fixture_suggestions_" + randomBytes(6).toString("hex");
  await mongoose.connect(uri, {dbName, serverSelectionTimeoutMS:5000});
  try {
    const towels = {_id:new mongoose.Types.ObjectId(), name:"Microfiber Sports Towels", category:"Towels",
      price:599, stock:3, isActive:true, image:"https://example.com/towel.jpg",supplierPurchaseCost:150};
    const entries = Array.from({length:12},(_,i)=>({_id:new mongoose.Types.ObjectId(),name:"Fixture joggers "+i,
      category:"Joggers",isActive:true,price:999,stock:1}));
    await Product.collection.insertMany([...entries,towels,{...towels,_id:new mongoose.Types.ObjectId(),name:"Hidden towel",isActive:false}]);
    for (const query of ["Microfiber Sports Towels","microfibr towels","towels under ₹600"]) {
      const result = await suggestions(query);
      assert.equal(result.matches[0].product.id,String(towels._id));
      assert.equal(result.matches[0].price,599);
      assert.ok(result.matches[0].available);
      assert.ok(!JSON.stringify(result).includes("supplierPurchaseCost"));
    }
    assert.equal((await suggestions("towels under 599")).matches.length,0);
    await Product.collection.updateOne({_id:towels._id},{$set:{price:749,stock:0}});
    const changed=(await suggestions("Microfiber Sports Towels")).matches[0];
    assert.equal(changed.price,749);
    assert.equal(changed.available,false);
    await Product.collection.updateOne({_id:towels._id},{$set:{isActive:false}});
    assert.equal((await suggestions("Microfiber Sports Towels")).matches.length,0);
    console.log("PASS bounded suggestions, outside-first-eight, strict budget, typo, current public price and stock");
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
