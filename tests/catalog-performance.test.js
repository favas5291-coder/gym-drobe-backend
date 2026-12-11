const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const Review = require("../models/Review");
const { getProducts } = require("../middleware/controllers/productController");

function response() {
  return {
    headers: {}, set(name, value) { this.headers[name] = value; },
    json(body) { this.body = body; }, status() { return this; },
  };
}

test("public catalogue fetches current products and ordered public reviews in one database command", async t => {
  const id = new mongoose.Types.ObjectId();
  t.mock.method(Product, "aggregate", async stages => {
    assert.deepEqual(stages[0], { $match: { isActive: true } });
    for (const field of ["supplier", "purchaseCost", "fulfillment", "meeshoProductLink",
      "marketplaceCommercial", "marketplaceAccount", "marketplaceListing", "creationDigest"]) {
      assert.equal(stages[1].$project[field], 0, field);
    }
    const lookup = stages[2].$lookup;
    assert.equal(lookup.from, Review.collection.name);
    assert.equal(lookup.localField, "_id");
    assert.equal(lookup.foreignField, "product");
    assert.deepEqual(lookup.pipeline[0], { $sort: { createdAt: -1 } });
    return [{ _id: id, name: "Gym T-Shirt", isActive: true, stock: 5, price: 950, reviews: [] }];
  });
  const res = response();
  await getProducts({}, res);
  assert.equal(Product.aggregate.mock.callCount(), 1);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.body.count, 1);
  const [product] = res.body.products;
  assert.equal(product.id, String(id));
  assert.equal(product.price, 950);
  assert.equal(product.stock, 5);
  assert.deepEqual(product.reviews, []);
  assert.equal(product.rating, 0);
});

test("overlapping public pages share one bounded read and later visits read fresh stock", async t => {
  const rows = Array.from({length:3}, (_,n)=>({_id:new mongoose.Types.ObjectId(),name:"Fixture "+n,stock:n+1,reviews:[]}));
  t.mock.method(Product, "aggregate", async stages => {
    assert.deepEqual(stages.slice(0, 3), [{ $match: { isActive: true } }, { $sort: { _id: 1 } }, { $limit: 3 }]);
    return rows;
  });
  const req = {query:{view:"page",limit:"2"}};
  const res = response();
  await Promise.all([getProducts(req,res),getProducts(req,response())]);
  assert.equal(Product.aggregate.mock.callCount(),1);
  assert.equal(res.body.count,2);
  assert.equal(res.body.nextCursor,String(rows[1]._id));
  rows[0].stock=0;
  await getProducts(req,res);
  assert.equal(Product.aggregate.mock.callCount(),2);
  assert.equal(res.body.products[0].stock,0);
  await getProducts({query:{view:"page",after:"invalid"}},res);
  assert.equal(Product.aggregate.mock.callCount(),2);
  assert.equal(res.body.success,false);
});

test("large historical review threads preserve the existing full catalogue response", async t => {
  const id = new mongoose.Types.ObjectId();
  t.mock.method(Product, "aggregate", async () => { throw Object.assign(new Error("BSON object too large"), {code:10334}); });
  t.mock.method(Product, "find", () => ({lean:async()=>[{_id:id,stock:2}]}));
  t.mock.method(Review, "find", () => ({sort:()=>({lean:async()=>[{_id:id,user:id,product:id,rating:4}]})}));
  const res = response();
  await getProducts({},res);
  assert.equal(res.body.count,1);
  assert.equal(res.body.products[0].reviewCount,1);
  assert.equal(res.body.products[0].rating,4);
});
