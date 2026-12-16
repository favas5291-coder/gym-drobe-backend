const assert = require("node:assert/strict"),
  crypto = require("node:crypto"),
  mongoose = require("mongoose");
const { once } = require("node:events");
const express = require("express");
const gateway = require("../../tests/helpers/marketplaceGateway.cjs")();
const samples = require("../../utils/operations/speedSamples").meter(() => {});
const { readPage } = require("../../utils/operations/checkoutLoad");
// Freeze both supplier boundaries before the worker or checkout imports them.
// No external requests, stock reservations or payment orders.
function fixture(id) {
  return {
    id,
    sku: "TEST-" + id,
    name: "Bag " + id,
    category: "Bag",
    brand: "Controlled",
    url: "/bags/" + id,
    images: ["https://scale.gymdrobe.com/bag.webp"],
    mrp: 2000,
    currency: "INR",
    sourcePrice: 999,
    regularPrice: 1499,
    stock: 5,
    inventoryUrl: "/inventory/" + id,
    fulfillmentReady: true,
  };
}
require("../../utils/partner/access").read = async (source, url) => {
  assert.equal(new URL(url, source.origin).href, "https://scale.gymdrobe.com/inventory/0");
  return { type: "application/json", buffer: Buffer.from(JSON.stringify(fixture("0"))) };
};
const M = require("../../models/PartnerImport"),
  Product = require("../../models/Product"),
  Supplier = require("../../models/Supplier");
const { enqueue, tick } = require("../../utils/partner/worker");
const { performance } = require("node:perf_hooks");
(async () => {
  const port = Number(process.env.PARTNER_TEST_PORT || 27157);
  const amount = Number(process.env.PARTNER_SCALE_ROWS || 2000),
    pageSize = 50;
  assert.ok(Number.isSafeInteger(amount) && amount >= 100 && amount <= 10000);
  assert.ok(Number.isSafeInteger(port) && port > 0 && port < 65536);
  let server;
  await mongoose.connect(
    "mongodb://127.0.0.1:" +
      port +
      "/partner_scale_" +
      crypto.randomBytes(5).toString("hex") +
      "?directConnection=true",
  );
  try {
    await Promise.all(
      [...Object.values(M), Product, Supplier].map((m) => m.init()),
    );
    const supplier = new mongoose.Types.ObjectId();
    await Supplier.collection.insertOne({
      _id: supplier,
      status: "active",
      name: "Fixture",
      verification: { status: "verified" },
      fulfillment: { dispatchToCustomer: true },
    });
    const source = await M.Connection.create({
      priceMode: "smart99",
      autoOffers:true,
      supplier,
      autoPublish: true,
      platform: "feed",
      origin: "https://scale.gymdrobe.com",
      feed: "https://scale.gymdrobe.com/feed?offset=0",
    });
    const reader = async (_s, url) => {
      const target = new URL(url);
      const offset = Number(target.searchParams.get("offset") || 0);
      const products = Array.from(
        { length: Math.min(pageSize, amount - offset) },
        (_, i) => fixture(String(i + offset)),
      );
      return {
        type: "application/json",
        buffer: Buffer.from(
          JSON.stringify({
            products,
            next:
              offset + pageSize < amount
                ? "/feed?offset=" + (offset + pageSize)
                : null,
          }),
        ),
      };
    };
    const app = express();
    app.use(samples.observe, express.json());
    app.use("/api/payments", require("../../routes/paymentRoutes"));
    app.use("/api/products", require("../../routes/productRoutes"));
    server = app.listen(0, "127.0.0.1");
    await once(server,"listening");
    const base = "http://127.0.0.1:" + server.address().port + "/api";
    let item;
    const ms = value => Number(value.toFixed(2));
    function distribution(list) {
      list.sort((a,b) => a-b);
      const rank = q => ms(list[Math.ceil(list.length*q)-1]);
      return {samples:list.length,p50:rank(0.5),p95:rank(0.95)};
    }
    // Recheck the same identities to catch duplicate writes and repeat pricing.
    for (const mode of ["import","sync"]) {
      const start = performance.now();
      const job = await enqueue(source._id, mode);
      const enqueueMs = ms(performance.now() - start);
      const details = [], quotes = [];
      let ticks = 0,
        reads = [];
      while ((await M.Job.findById(job._id).select("active").lean()).active) {
        await M.Job.updateOne({ _id: job._id }, { $set: { due: new Date(0) } });
        const processing = readPage(() => tick(reader));
        const t = performance.now();
        await Product.find({ isActive: true })
          .select("name price image")
          .limit(8)
          .lean();
        reads.push(performance.now() - t);
        // At most 50 samples per pass, keeping both passes inside the existing
        // public checkout quota even on the largest catalogue.
        if (item && ticks % Math.ceil(amount / pageSize / 50) === 0) {
          const began = performance.now();
          const detail = await fetch(base + "/products/" + item.id + "?view=detail");
          const body = await detail.json();
          assert.equal(detail.status, 200, body.code);
          assert.equal(body.product.price, 1099);
          details.push(performance.now() - began);
          const quoteStart = performance.now();
          const res = await fetch(base + "/payments/checkout/quote", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ items:[item], pincode:"673001", paymentMethod:"razorpay", deliveryMethod:"standard" }),
          });
          const result = await res.json();
          assert.equal(res.status, 200, result.code);
          assert.equal(result.quote.inventoryReserved, false);
          assert.equal(result.quote.items[0].price, 1099);
          quotes.push(performance.now() - quoteStart);
        }
        await processing;
        if (!item) {
          const row = await M.Listing.findOne({ connection:source._id, externalId:"0" }).select("product").lean();
          assert.ok(row?.product);
          item = { id:String(row.product), quantity:1, selectedSize:"", selectedColor:"" };
        }
        if (++ticks > amount) throw Error("Unexpected job loop.");
      }
      const done = await M.Job.findById(job._id);
      assert.equal(done.failed, 0, done.issues.join(", "));
      assert.equal(done.published, mode === "import" ? amount : 0);
      assert.equal(await M.Listing.countDocuments({connection:source._id}),amount);
      assert.equal(await Product.countDocuments(), amount);
      assert.ok(quotes.length);
      assert.equal(gateway.orders.size,0);
      assert.equal(await Product.countDocuments({price:1099}),amount);
      assert.equal(await Product.countDocuments({"variantPrices.comparison.percent":26}),amount);
      const elapsed = performance.now() - start;

      console.log(
        JSON.stringify({
          mode, enqueueMs,
          products: amount,
          pages: Math.ceil(amount / pageSize),
          ticks,
          elapsedMs: Math.round(elapsed),
          productsPerSecond: Math.round((amount * 1000) / elapsed),
          concurrentHomeQueryP95ms: distribution(reads).p95,
          concurrentDetailMs: distribution(details),
          concurrentQuoteMs: distribution(quotes),
          environment:
            "Single local MongoDB replica on loopback, controlled input, scheduled delays accelerated",
          externalNetwork: false,
        }),
      );
    }
  } finally {
    server?.close();
    await samples.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
