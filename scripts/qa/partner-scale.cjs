const assert = require("node:assert/strict"),
  crypto = require("node:crypto"),
  mongoose = require("mongoose");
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
        (_, i) => {
          const id = String(i + offset);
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
            regularPrice:1499,
            stock: 5,
            inventoryUrl: "/inventory/" + id,
            fulfillmentReady: true,
          };
        },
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
    const start = performance.now();
    const job = await enqueue(source._id, "import");
    let ticks = 0,
      reads = [];
    while ((await M.Job.findById(job._id).select("active").lean()).active) {
      await M.Job.updateOne({ _id: job._id }, { $set: { due: new Date(0) } });
      const processing = tick(reader);
      const t = performance.now();
      await Product.find({ isActive: true })
        .select("name price image")
        .limit(8)
        .lean();
      reads.push(performance.now() - t);
      await processing;
      if (++ticks > amount) throw Error("Unexpected job loop.");
    }
    const done = await M.Job.findById(job._id);
    assert.equal(done.failed, 0, done.issues.join(", "));
    assert.equal(done.published, amount);
    assert.equal(await Product.countDocuments({price:1099}),amount);
    assert.equal(await Product.countDocuments({"variantPrices.comparison.percent":26}),amount);
    const elapsed = performance.now() - start;
    reads.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        products: amount,
        pages: Math.ceil(amount / pageSize),
        ticks,
        elapsedMs: Math.round(elapsed),
        productsPerSecond: Math.round((amount * 1000) / elapsed),
        concurrentHomeQueryP95ms: Number(
          reads[Math.floor(reads.length * 0.95)].toFixed(2),
        ),
        environment:
          "Single local MongoDB replica on loopback, controlled input, scheduled delays accelerated",
        externalNetwork: false,
      }),
    );
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
