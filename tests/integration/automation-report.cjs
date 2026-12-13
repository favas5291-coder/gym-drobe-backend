const mongoose = require("mongoose");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const {
  Job,
  Listing,
  Audit,
  Digest,
  Connection,
} = require("../../models/PartnerImport");
const { digest } = require("../../utils/partner/inventory");
const { reportPeriod } = require("../../utils/partner/automationReport");

async function run() {
  const uri = process.env.GYMDROBE_TEST_MONGO_URI || "";
  assert.match(
    uri,
    /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/gymdrobe_fixture_[a-z\d_]+\?/,
  );
  await mongoose.connect(uri, {
    dbName: "gymdrobe_fixture_report_" + randomUUID(),
  });
  try {
    const now = Date.parse("2026-12-14T01:30:00Z"),
      { key, start, end } = reportPeriod(now);
    const oid = () => new mongoose.Types.ObjectId();
    const connection = oid(),
      listing = oid();
    await Connection.collection.insertOne({
      _id: connection,
      lastStockSync: start,
    });
    await Listing.collection.insertMany([
      {
        connection,
        externalId: "a",
        publicationState: "blocked",
        problem: "missing",
        verificationError: "failed",
      },
      {
        connection,
        externalId: "b",
        publicationState: "excluded",
        problem: "excluded",
      },
      {
        connection,
        externalId: "c",
        publicationState: "protected",
        problem: "protected",
      },
    ]);
    await Audit.collection.insertMany([
      {
        listing,
        type: "updated",
        createdAt: start,
        before: { price: 100 },
        after: { price: 200, isActive: true },
      },
      { listing, type: "restocked", createdAt: start },
      { listing, type: "sold-out", createdAt: end },
    ]);
    await Job.collection.insertMany([
      { connection, active: false, updatedAt: start, failed: 0, repaired: 2 },
      {
        connection,
        active: false,
        updatedAt: start,
        failed: 1,
        repaired: 0,
        status: "partial",
      },
    ]);
    const deliveries = [];
    const send = async (message) => {
      deliveries.push(message);
    };
    process.env.INVENTORY_REPORT_EMAIL = "local@example.test";
    await Promise.all([digest(now, send), digest(now, send)]);
    await digest(now + 60000, send);
    assert.equal(deliveries.length, 1);
    const record = await Digest.findById(key).lean();
    const result = record.stats.automation;
    assert.equal(record.status, "sent");
    for (const [k, v] of Object.entries({
      products: 3,
      brands: 1,
      attention: 1,
      repaired: 2,
      published: 1,
      prices: 1,
      failed: 1,
      soldOut: 0,
      restocked: 1,
    }))
      assert.equal(result[k], v, k);
    await Digest.updateOne(
      { _id: key },
      { $unset: { "stats.automation": "" } },
    );
    await digest(now, send);
    assert.equal((await Digest.findById(key)).stats.automation.prices, 1);
    assert.equal(deliveries.length, 1);
    console.log(
      "PASS isolated Mongo digest, period boundaries, concurrent workers, legacy upgrade, no external sends.",
    );
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
