"use strict";

const assert = require("node:assert/strict");
const { Connection, Listing, Job } = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const { enqueue, tick } = require("../../utils/partner/worker");

// Called only by the local, disposable replica-set fixture.
module.exports = async function reconsider(supplier) {
  const origin = "https://fixture-reconsider.gymdrobe.com";
  const brand = await Connection.create({
    origin,
    platform: "feed",
    feed: origin + "/feed",
    logoCheckedAt: new Date(),
    supplier,
    repairEnabled: true,
    dispatchConfirmed: true,
    interval: 0,
    priceMode: "smart99",
    currency: "INR",
    autoPublish: true,
    releaseWhenReady: false,
  });
  // A staged page has an empty error string. Do not count that as a
  // failed scan in the digest or during a rolling worker restart.
  const { summary } = require("../../utils/partner/inventory");
  const failures = (await summary()).failed;
  const clean = await Job.create({
    connection: brand._id,
    active: true,
    scanError: "",
  });
  assert.equal((await summary()).failed, failures);
  await Job.updateOne(
    { _id: clean._id },
    { $set: { scanError: "Temporary supplier error" } },
  );
  assert.equal((await summary()).failed, failures + 1);
  await Job.deleteOne({ _id: clean._id });
  const item = (i) => ({
    id: "fixture-" + i,
    name: "Fixture Shirt " + i,
    brand: "Check",
    category: "T-Shirts",
    url: origin + "/shirt/" + i,
    images: [origin + "/photo.jpg"],
    fulfillmentReady: true,
    inventoryUrl: "/stock/" + i,
    currency: "INR",
    variants: ["S", "M"].map((size, index) => ({
      size,
      color: "Black",
      sourcePrice: 500 + 100 * index,
      stock: 2,
    })),
  });
  const rows = Array.from({ length: 90 }, (_, i) => item(i));
  rows[0].mrp = 999;
  let reads = 0;
  const reader = async () => {
    reads++;
    return {
      buffer: Buffer.from(JSON.stringify({ products: rows })),
      type: "application/json",
    };
  };
  const finish = async (id) => {
    for (let i = 0; i < 20; i++) {
      const job = await Job.findById(id);
      if (!job.active) {
        assert.equal(job.failed, 0, job.issues.join(", "));
        return job;
      }
      await Job.updateOne({ _id: id }, { $set: { due: new Date(0) } });
      await tick(reader);
    }
    throw Error("Reconsideration job did not finish.");
  };
  const run = async (mode = "sync") =>
    finish((await enqueue(brand._id, mode))._id);
  const handlers = {};
  require("../../routes/repairRoutes")(
    {
      post: (name, fn) => {
        handlers[name] = fn;
      },
    },
    (fn) => fn,
    (m) => Error(m),
  );
  const call = (name, options = {}) =>
    handlers["/repair/" + name]({
      body: { source: brand.id, ...options },
      user: { _id: supplier },
    });
  async function apply(options) {
    const preview = await call("preview", options);
    const result = await call("apply", {
      ...options,
      token: preview.token,
      confirm: true,
    });
    return result.job && finish(result.job);
  }
  const expected = { found: 90, published: 1, waiting: 89, missingMrp: 89 };
  assert.deepEqual((await run("import")).catalogue, expected);
  await Listing.updateMany(
    { connection: brand._id, problem: { $gt: "" } },
    { $set: { publicationHold: true, publicationState: "blocked" } },
  );
  const initial = await call("preview");
  assert.equal(initial.catalogue.published, 1);
  assert.equal(initial.catalogue.missingMrp, 89);
  assert.equal(initial.catalogue.ready, 0);
  assert.equal(initial.catalogue.autoRelease, false);
  await Connection.updateOne(
    { _id: brand._id },
    { $set: { mrpDraft: { mode: "auto", check: "complete" } } },
  );
  const activeOnly = { publish: true, activateOnly: true };
  await assert.rejects(
    apply({ ...activeOnly, ceilingProfit: 1 }),
    /approve changes/,
  );
  const updated = await apply(activeOnly);
  assert.deepEqual(updated.catalogue, expected);
  assert.equal(updated.status, "needs-review");
  assert.equal(updated.outOfScope, 89);
  assert.equal(updated.published, 0);
  const before = reads;
  const all = { publish: true, remaining: true, publishAll: true, approveWaiting: true };
  await assert.rejects(apply(all), /Confirm permission/);
  await assert.rejects(apply({ ...all, selected: [] }), /approved brand/);
  const approved = await apply({ ...all, confirmContent: true });
  assert.equal(approved.existingOnly, false);
  assert.ok(reads > before);
  const granted = await Connection.findById(brand._id);
  assert.equal(granted.releaseWhenReady, true);
  assert.equal(String(granted.cataloguePermission.approvedBy), String(supplier));
  assert.equal(granted.cataloguePermission.origin, origin);
  assert.equal(granted.mrpRequired, true);
  assert.equal((await apply(all)).published, 0);
  assert.equal((await Connection.findById(brand._id)).cataloguePermission.approvedAt.getTime(),
    granted.cataloguePermission.approvedAt.getTime());
  assert.equal(approved.review, 89);
  assert.deepEqual(approved.catalogue, expected);
  // An active-only update and an authorized release are separate decisions.
  const find = (i) => ({ connection: brand._id, externalId: "fixture-" + i });
  await Listing.updateOne(find(88), {
    $set: { publicationHold: true, publicationState: "excluded" },
  });
  await Listing.updateOne(find(89), { $set: { "overrides.unpublish": true } });
  await Listing.updateOne(find(1), {
    $set: { publicationHold: true, publicationState: "blocked" },
  });
  for (const row of rows) row.mrp = 999;
  const released = await run();
  assert.equal(released.published, 87);
  assert.equal(released.repaired, 87);
  assert.equal((await run()).published, 0);
  assert.equal((await Listing.findOne(find(1))).publicationHold, false);
  const now = await call("preview");
  assert.equal(now.catalogue.published, 88);
  assert.equal(now.catalogue.protected, 1);
  assert.equal(now.catalogue.excluded, 1);
  assert.equal(now.catalogue.autoRelease, true);
  await assert.rejects(
    apply({ remaining: true, publish: true, selected: ["p_fixture-88"] }),
    /eligible products/,
  );
  const saved = {
    autoPublish: false,
    releaseWhenReady: false,
    remaining: true,
  };
  await apply({ ...saved, publish: false });
  rows.push({ ...item(90), mrp: 999, images: [] });
  await run();
  const retry = await call("preview");
  assert.equal(retry.catalogue.retryable, 1);
  assert.equal(retry.candidates, 0);
  rows[90].images = [origin + "/photo.jpg"];
  const done = await apply({ ...saved, publish: true });
  assert.equal(done.published, 1);
  assert.equal(done.catalogue.published, 89);
  assert.equal(done.catalogue.waiting, 2);
  assert.equal(
    await Product.countDocuments({ brand: "Check", isActive: true }),
    89,
  );
  const first = await Listing.findOne(find(0));
  await Product.updateOne(
    { _id: first.product },
    { $set: { "variantPrices.1.customerUnitAmount": 79900 } },
  );
  const price = await call("preview");
  assert.equal(price.liveChange, true);
  await assert.rejects(apply({ ...saved, publish: false }), /approve changes/);
  console.log(
    "PASS 1 active + 89 held, operation vs catalogue totals, scoped authorization, later supplier evidence, protected exclusions, direct retry, settings-only and variant consent.",
  );
};
