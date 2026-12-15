"use strict";
// Random disposable loopback DB, no external services or credentials. Each
// stage checks all products in bounded batches and simulates 8 concurrent readers.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const Product = require("../../models/Product");
const { sample, summarize } = require("../../utils/operations/quality");
const { visible } = require("../../utils/partner/storeVisibility");

async function run() {
  const port = Number(process.env.PARTNER_TEST_PORT || 27157);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  const db = "quality_" + randomUUID().replaceAll("-", "");
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + db + "?directConnection=true",
    { serverSelectionTimeoutMS: 3000 });
  try {
    await Product.init();
    let total = 0;
    for (const count of [100, 1000, 10000, 100000]) {
      while (total < count) {
        const rows = Array.from({ length: Math.min(1000, count - total) }, () => {
          const id = ++total;
          return { name: "Fixture " + id, slug: "item-" + id, sku: "SKU" + id,
            productCode: "TEST" + id, image: "/example.jpg", isActive: true,
            brand: "Controlled", price: 899, sizes: ["S", "M"], colors: ["Red"],
            stock: id % 10 ? 1 : 0, variants: { Red: { S: id % 10 ? 1 : 0, M: 0 } } };
        });
        await Product.collection.insertMany(rows);
      }
      const start = performance.now();
      const times = await Promise.all(Array.from({ length: 8 }, async () => {
        const begin = performance.now();
        const { result } = await sample(new Date());
        assert.equal(result.checked, Math.min(128, count));
        assert.equal(result.defects, 0);
        return Math.ceil(performance.now() - begin);
      }));
      const full = performance.now();
      let checked = 0, held = 0;
      const cursor = Product.find(visible).sort({ _id: 1 }).lean().cursor({ batchSize: 512 });
      await cursor.eachAsync(batch => {
        const result = summarize(batch, new Date());
        assert.equal(result.defects, 0);
        checked += result.checked;
        held += result.held;
      }, { batchSize: 128 });
      assert.equal(checked, count);
      assert.equal(held, count / 10);
      console.log(JSON.stringify({ checked, held, customers: times.length, maxSampleMs: Math.max(...times),
        fullScanMs: Math.ceil(performance.now() - full), totalReadMs: Math.ceil(performance.now() - start) }));
    }
  } finally {
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
