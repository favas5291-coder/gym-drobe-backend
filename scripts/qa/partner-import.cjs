"use strict";
// Uses a new database on a local test replica set and controlled partner responses.
const assert = require("node:assert/strict"),
  mongoose = require("mongoose"),
  crypto = require("node:crypto");
const models = require("../../models/PartnerImport"),
  Product = require("../../models/Product"),
  Supplier = require("../../models/Supplier");
const { enqueue, tick } = require("../../utils/partner/worker"),
  { verifyPartnerItems } = require("../../utils/partner/checkout");
const port = Number(process.env.PARTNER_TEST_PORT || 27157);
const uri =
  "mongodb://127.0.0.1:" +
  port +
  "/partner_qa_" +
  crypto.randomBytes(6).toString("hex") +
  "?directConnection=true";
const item = (id, stock = 3, price = 1000) => ({
  id,
  name: "Product " + id,
  brand: "Fixture",
  category: "Bag",
  url: "/p/" + id,
  currency: "INR",
  mrp: 2500,
  images: ["https://fixture-partner.gymdrobe.com/image.webp"],
  inventoryUrl: "/inventory/" + id,
  fulfillmentReady: true,
  variants: [
    { size: "S", color: "Red", stock: 2, sourcePrice: 500 },
    { size: "M", color: "Red", stock, sourcePrice: price },
  ],
});
(async () => {
  await mongoose.connect(uri);
  try {
    await Promise.all(
      [...Object.values(models), Product, Supplier].map((m) => m.init()),
    );
    const supplier = new mongoose.Types.ObjectId();
    await Supplier.collection.insertOne({
      _id: supplier,
      name: "Controlled supplier",
      status: "active",
      verification: { status: "verified" },
      fulfillment: { dispatchToCustomer: true },
    });
    let rows = [item("1"), item("2")],
      offline = false;
    const reader = async (_source, url) => {
      if (offline) throw Error("Controlled source offline");
      const path = new URL(url, "https://fixture-partner.gymdrobe.com")
        .pathname;
      const data = path.startsWith("/inventory/")
        ? rows.find((r) => r.id === path.split("/").pop())
        : path === "/feed"
          ? { products: rows.slice(0, 1), next: "/page2" }
          : { products: rows.slice(1) };
      return {
        buffer: Buffer.from(JSON.stringify(data)),
        type: "application/json",
      };
    };
    const c = await models.Connection.create({
      origin: "https://fixture-partner.gymdrobe.com",
      feed: "https://fixture-partner.gymdrobe.com/feed",
      platform: "feed",
      supplier,
      autoPublish: true,
      interval: 5,
    });
    async function finish(job) {
      for (let n = 0; n < 200; n++) {
        const state = await models.Job.findById(job._id);
        if (!state.active) {
          assert.deepEqual(state.issues, []);
          return state;
        }
        await models.Job.updateOne(
          { _id: job._id },
          { $set: { due: new Date(0) } },
        );
        await tick(reader);
      }
      throw Error("Job did not complete.");
    }
    let job = await enqueue(c._id, "import");
    assert.equal(String((await enqueue(c._id))._id), String(job._id));
    await tick(reader);
    assert.equal(
      await Product.countDocuments(),
      1,
      JSON.stringify(
        await models.Job.findById(job._id).select("issues status"),
      ),
    );
    // Reclaim a crashed worker's lease and continue at the saved cursor.
    await models.Job.updateOne(
      { _id: job._id },
      {
        $set: {
          status: "running",
          lease: "test-crash",
          leaseUntil: new Date(0),
        },
      },
    );
    job = await finish(job);
    assert.equal(job.imported, 2);
    assert.equal(job.published, 2);
    assert.equal(await Product.countDocuments({ isActive: true }), 2);
    const listing = await models.Listing.findOne({ externalId: "1" });
    const product = () =>
      Product.findById(listing.product).select("+partnerListing");
    let p = await product();
    assert.equal(p.variantPrices[1].customerUnitAmount, 110000);
    const cart = [
      { product: p._id, quantity: 1, selectedSize: "M", selectedColor: "Red" },
    ];
    await verifyPartnerItems(cart, [p], reader);
    const reservations = require("../../utils/partner/reservations");
    const order = new mongoose.Types.ObjectId(),
      states = new Map();
    let effects = 0;
    const partner = async (_source, hold, action) => {
      const key = String(hold._id),
        state = { hold: "held", commit: "committed", release: "released" }[
          action
        ];
      if (states.get(key) !== state) {
        states.set(key, state);
        effects++;
      }
      return {
        reservationId: key,
        state,
        expiresAt: new Date(Date.now() + 300000),
      };
    };
    await models.Connection.updateOne(
      { _id: c._id },
      {
        $set: {
          reservationUrl: "https://fixture-partner.gymdrobe.com/reservations",
        },
      },
    );
    const heldCart = cart.map((i) => ({
      ...i,
      price: 1100,
      sourcing: { partnerListing: listing._id },
    }));
    await reservations.reserve(order, heldCart, partner);
    await reservations.reserve(order, heldCart, partner);
    assert.equal(await models.Reservation.countDocuments({ order }), 1);
    assert.equal(effects, 1);
    await reservations.confirm(order, partner);
    await reservations.confirm(order, partner);
    assert.equal(effects, 2);
    const held = await models.Reservation.findOne({ order });
    await reservations.transition(held, "release", partner);
    assert.equal(effects, 3);
    console.log(
      "PASS repeated hold and commit use one supplier reservation; cancellation releases it.",
    );

    rows[0] = item("1", 0, 999);
    await assert.rejects(verifyPartnerItems(cart, [p], reader), {status:409, code:"SUPPLIER_RECHECK_REQUIRED",message:"Sorry, this product is currently out of stock. Please choose another available option."});
    rows.push(item("3"));
    job = await finish(await enqueue(c._id));
    p = await product();
    assert.equal(p.variants.Red.M, 0);
    assert.equal(p.variants.Red.S, 2);
    assert.equal(p.variantPrices[1].customerUnitAmount, 109890);
    assert.equal(job.imported, 1);
    assert.equal(await Product.countDocuments(), 3);
    rows[0] = item("1", 7, 999);
    await finish(await enqueue(c._id));
    p = await product();
    assert.equal(p.variants.Red.M, 7);
    await verifyPartnerItems(cart, [p], reader);
    offline = true;
    job = await enqueue(c._id);
    await tick(reader);
    const failed = await models.Job.findById(job._id);
    assert.equal(failed.status, "queued");
    assert.equal(await Product.countDocuments({ isActive: true }), 3);
    await assert.rejects(verifyPartnerItems(cart, [p], reader));
    offline = false;
    await finish(job);
    // Recognize existing editor records using a canonical private sourcing link.
    const manualRow = item("editor");
    const manual = await Product.create({
      name: "Existing editor product",
      slug: "existing-editor",
      sku: "EDITOR-1",
      price: 777,
      stock: 7,
      brand: manualRow.brand,
      category: manualRow.category,
      supplier,
      isActive: true,
      meeshoProductLink: c.origin + manualRow.url + "?utm_source=old",
    });
    rows.push(manualRow);
    const manualRun = await finish(await enqueue(c._id, "import"));
    assert.equal(manualRun.imported, 0);
    assert.equal((await Product.findById(manual._id)).price, 777);
    assert.equal(await Product.countDocuments({ name: manualRow.name }), 0);
    rows.pop();
    console.log(
      "PASS editor URL tracking parameters, stable identity and manual price preservation.",
    );
    rows[0].discontinued = true;
    await finish(await enqueue(c._id));
    assert.equal((await product()).isActive, false);
    const other = await models.Connection.create({
      origin: "https://fixture-second.gymdrobe.com",
      platform: "feed",
      feed: "https://fixture-second.gymdrobe.com/feed",
      supplier,
      autoPublish: false,
    });
    // Reusing an external ID across different brands creates separate unpublished products.
    const f = await enqueue(other._id, "import");
    await finish(f);
    assert.equal(
      await models.Listing.countDocuments({ connection: other._id }),
      3,
    );
    console.log(
      "PASS pagination, duplicate jobs, restart, auto-publication, decimal pricing, variant checkout, stock loss, restock, new products, source outage, recovery, discontinuation and isolated brands.",
    );
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
