const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const Review = require("../models/Review");
const { getProducts } = require("../middleware/controllers/productController");

test("public catalogue uses lean read and excludes confidential product fields", async () => {
  const originalAggregate = Product.aggregate;
  const originalReviewFind = Review.find;
  const id = new mongoose.Types.ObjectId();
  let leanCalls = 0;
  let response = null;
  let cacheHeader = "";
  Product.aggregate = ([{ $match: query }, trim, { $project: fields }]) => ({ option: async options => {
    const [, preview, active] = trim.$replaceWith.$cond;
    assert.equal(preview.previewStatus, "$previewStatus");
    assert.equal(preview.variantPrices, undefined);
    assert.equal(active, "$$ROOT");
    assert.equal(fields.reviews, 0);
    assert.equal(fields.purchaseCost, 0);
    assert.equal(fields["previewStatus.options.estimatePaise"], 0);
    assert.equal(options.batchSize, 1000);
    assert.equal(options.limit, undefined);
    assert.deepEqual(query.$or[0], {isActive:true,catalogueOnly:{$ne:true}});
    assert.deepEqual(query.$or[1], {isActive:false,catalogueOnly:true,partnerArchived:{$ne:true},partnerListing:{$type:"objectId"}});
      leanCalls++;
      return [{_id:id,name:"Gym T-Shirt",isActive:true,stock:5,price:950,
        variantPrices:[{size:"S", customerUnitAmount:95000, supplierAmount:10000}],
        delivery:{available:true},supplier:new mongoose.Types.ObjectId(),
        purchaseCost:200,fulfillment:{stockSource:"supplier"},meeshoProductLink:"https://example.org/private"}];
  }});
  Review.find = query => {
    assert.equal(String(query.product.$in[0]),String(id));
    return { sort: () => ({lean: async()=>[]}) };
  };
  try {
    await getProducts({},{
      set(name,value){if(name==="Cache-Control") cacheHeader=value;},
      json(body){response=body;return this;}
    });
    assert.equal(leanCalls,1);
    assert.equal(cacheHeader,"no-store","Live stock and prices must not be cached publicly");
    assert.equal(response.success,true);
    assert.equal(response.count,1);
    assert.equal(response.products[0].id,String(id));
    assert.equal(response.products[0].price,950);
    assert.equal(response.products[0].stock,5);
    assert.equal(response.products[0].variantPrices[0].supplierAmount, undefined);
    assert.equal(response.products[0].variantPrices[0].customerUnitAmount, 95000);
    assert.equal(response.products[0].supplier,undefined);
    assert.equal(response.products[0].purchaseCost,undefined);
    assert.equal(response.products[0].fulfillment,undefined);
    assert.equal(response.products[0].meeshoProductLink,undefined);
  } finally {
    Product.aggregate=originalAggregate;
    Review.find=originalReviewFind;
  }
});


test("full catalogue skips preview reviews without changing order or public review fields", async t => {
  const { attachReviews } = require("../utils/productReviews");
  const preview = { _id: new mongoose.Types.ObjectId(), catalogueOnly: true };
  const active = { _id: new mongoose.Types.ObjectId() };
  let requests = 0;
  t.mock.method(Review, "find", (query, fields) => {
    requests++;
    assert.deepEqual(query.product.$in, [active._id]);
    assert.equal(fields.user, 0);
    assert.equal(fields.photo, 0);
    assert.equal(query.hidden.$ne, true);
    return {sort: () => ({ lean: async () => [{ product: active._id, rating: 4 }] })};
  });
  const only = await attachReviews([preview]);
  assert.equal(requests, 0);
  assert.equal(only.length, 1);
  const rows = await attachReviews([preview,active]);
  assert.equal(requests, 1);
  assert.deepEqual(rows.map(row => row._id), [preview._id,active._id]);
  assert.deepEqual(rows.map(row => row.reviewCount), [0,1]);
  assert.equal(rows[1].rating, 4);
});

test("a burst of full catalogue reads shares one lookup and the next request reads fresh data", async t => {
  let calls = 0;
  t.mock.method(Product,"aggregate",() => ({option:async () => {
    calls++;
    await new Promise(resolve => setImmediate(resolve));
    return [];
  }}));
  async function read() {
    let result;
    await getProducts({}, {
      set(name,value) { if(name === "Cache-Control") assert.equal(value,"no-store"); },
      json(body) { result = body; },
    });
    return result;
  }
  const rows = await Promise.all(Array.from({length:16}, read));
  assert.ok(rows.every(x => x.success && x.count === 0));
  assert.equal(calls,1);
  assert.equal((await read()).success, true);
  assert.equal(calls,2);
});

test("the database connection preserves an explicit wire compression policy", async t => {
  const options = [];
  t.mock.method(mongoose,"connect", async (uri,config) => {
    options.push(config);
    return { connection:{host:"local-test"} };
  });
  const connect = require("../config/db");
  const saved = {...process.env};
  try {
    process.env.MONGO_URI = "mongodb://127.0.0.1/fixture";
    delete process.env.GYMDROBE_DB_COMPRESSION;
    await connect();
    process.env.GYMDROBE_DB_COMPRESSION = "off";
    await connect();
    delete process.env.GYMDROBE_DB_COMPRESSION;
    process.env.MONGO_URI += "?replicaSet=rs0&compressors=none";
    await connect();
  } finally {
    for (const key of ["MONGO_URI","GYMDROBE_DB_COMPRESSION"]) {
      if (saved[key] == null) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  assert.deepEqual(options[0].compressors,["zlib"]);
  assert.equal(options[0].zlibCompressionLevel,1);
  for (const option of options.slice(1)) assert.deepEqual(option,{serverSelectionTimeoutMS:10000});
});
