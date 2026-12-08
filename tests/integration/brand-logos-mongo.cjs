const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const express = require("express");
const mongoose = require("mongoose");
const sharp = require("sharp");
const jwt = require("jsonwebtoken");
const User = require("../../models/User");
const Brand = require("../../models/Brand");
const Product = require("../../models/Product");
const { Media, Quota, Audit } = require("../../models/Marketplace");
const router = require("../../routes/brandRoutes");
const uri = process.env.GYMDROBE_TEST_MONGO_URI || "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/gymdrobe_fixture_[a-z\d_]+\?/.test(uri) || !uri.includes("replicaSet=")) {
  throw new Error("Use an isolated loopback Mongo replica set.");
}

async function main() {
  const dbName = `gymdrobe_fixture_brand_${randomBytes(6).toString("hex")}`;
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 8000 });
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/api/brands", router());
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    await Promise.all([User, Brand, Product, Media, Quota, Audit].map(model => model.createIndexes()));
    const admin = await User.create({ name: "QA Admin", email: "qa-brand@example.test", password: "Brand-Fixture-Only-123", role: "admin" });
    const token = jwt.sign({ userId: String(admin._id), authVersion: 0 }, process.env.JWT_SECRET);
    const call = (path, body, authorized = false) => fetch(base + "/brands" + path, {
      method: body ? "POST" : "GET",
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(authorized ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const list = async () => (await (await call("/admin", null, true)).json()).brands;
    const image = await sharp({ create: { width: 100, height: 42, channels: 3, background: "#0f3d3a" } }).png().toBuffer();
    const mime = "image/png";
    const base64 = image.toString("base64");

    await Product.collection.insertMany(["Adidas", " ADIDAS ", "Ad idas", "Sold out"].map((brand,i) => ({
      brand, sku: "fixture-"+i, slug: "fixture-"+i, price: 500, stock: i === 3 ? 0 : 2, isActive:true
    })));
    const { discover } = require("../../utils/brandLogoSources");
    const candidates = await discover("https://example.test/", async (url,asset) => asset ?
      { url, buffer:image, type:"image/png" } : { url, buffer:Buffer.from('<script type="application/ld+json">{"@type":"Organization","logo":"/mark.png"}</script><header><img alt="logo" src="/wide.png"></header>') });
    assert.equal(candidates.length, 2);
    assert.deepEqual(await discover("https://example.test/",async url=>({url,buffer:Buffer.from("<title>Home</title>")})),[]);
    assert.equal((await call("/admin/discover",{ website:"https://127.0.0.1/" }, true)).status,422);
    assert.equal((await call("/admin", null)).status,401);
    const customer = await User.create({ name:"Shopper", email:"shopper@example.test", password:"Brand-Fixture-Only-123", role:"customer" });
    const customerToken = jwt.sign({ userId:String(customer._id), authVersion:0 },process.env.JWT_SECRET);
    const forbidden = await fetch(base+"/brands/admin/discover",{method:"POST",headers:{"Content-Type":"application/json", Authorization:"Bearer "+customerToken},body:JSON.stringify({website:"https://example.test"})});
    assert.equal(forbidden.status,403);
    assert.equal((await call("/admin/adidas/save",{ revision:0 })).status,401);
    const selected = (await list()).find(row => row.key === "adidas");
    assert.equal(selected.count,2);
    assert.equal(selected.ambiguous,true);
    assert.equal((await call("/admin/ad%20idas/save",{website:"https://example.test/",revision:0},true)).status,200);
    assert.equal((await list()).find(row=>row.key==="ad idas").website,"https://example.test/");
    const body = {revision:0, website:"https://example.test/", artwork:{mime,base64}};
    const saved = await Promise.all([call("/admin/adidas/save",body,true),call("/admin/adidas/save",body,true)]);
    assert.ok(saved.some(r=>r.ok));
    assert.equal(await Brand.countDocuments({_id:"adidas"}),1);
    const reopened = (await list()).find(row => row.key === "adidas");
    assert.equal(reopened.website,body.website);
    const publicRows = (await (await call("")).json()).brands;
    assert.ok(!publicRows.some(row => row.key === "sold out" || "website" in row));
    assert.equal(publicRows.find(row=>row.key==="adidas").logoPath,reopened.logoPath);
    assert.equal((await call(reopened.logoPath.replace("/brands",""))).headers.get("content-type"),"image/webp");
    assert.equal((await call("/admin/adidas/save",{...body,revision:1,artwork:{mime,base64:"Zm9v"}},true)).status,415);
    assert.equal((await list()).find(row=>row.key==="adidas").logoPath,reopened.logoPath);
    assert.equal((await call("/admin/adidas/save",{revision:1,website:body.website,remove:true},true)).status,200);
    assert.equal((await call(reopened.logoPath.replace("/brands",""))).status,404);
    console.log("PASS admin access, bounded discovery, website retention, duplicate saves, normalized counts, publish, failed replacement and removal.");
  } finally {
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
