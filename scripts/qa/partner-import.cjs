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
    async function finish(job, expectedFailures = 0) {
      for (let n = 0; n < 200; n++) {
        const state = await models.Job.findById(job._id);
        if (!state.active) {
          assert.equal(state.issues.length, expectedFailures, state.issues.join(", "));
          return state;
        }
        await models.Job.updateOne(
          { _id: job._id },
          { $set: { due: new Date(0) } },
        );
        await tick(reader, "inventory");
        await tick(reader, "pricing");
      }
      throw Error("Job did not complete.");
    }
    let job = await enqueue(c._id, "import");
    assert.equal(String((await enqueue(c._id))._id), String(job._id));
    assert.equal(await tick(reader, "pricing"), false);
    await tick(reader, "inventory");
    assert.equal(await Product.countDocuments(), 0);
    const staged = await models.Job.findById(job._id);
    assert.ok(staged.observedAt);
    assert.equal(staged.staged.rows.length, 1);
    assert.equal(await tick(reader, "inventory"), false);
    const consumers = await Promise.all([tick(reader, "pricing"), tick(reader, "pricing")]);
    assert.equal(consumers.filter(Boolean).length, 1);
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
    // Simulate a private sitemap scan sleeping between the producer and consumer.
    const cursor = JSON.stringify({pages:["/products/shirt"]});
    const next = JSON.stringify({pages:["/products/jeans"]});
    const delayed = await models.Job.create({
      connection:c._id, mode:"sync", status:"queued", active:true, due:new Date(0),
      cursor, page:100, discovered:294, discoveryMethod:"sitemap",
      staged:{discoveryMethod:"sitemap",rows:[item("stale")],next},
      visited:["earlier",crypto.createHash("sha256").update(next).digest("hex")],
      observedAt:new Date(0),observedRevision:0,
    });
    await tick(reader,"pricing");
    const resumed=await models.Job.findById(delayed._id).select("+visited").lean();
    assert.equal(resumed.active,true);
    assert.equal(resumed.cursor,cursor);
    assert.equal(resumed.discovered,294);
    assert.equal(resumed.page,100);
    assert.equal(resumed.staged,null);
    assert.deepEqual(resumed.visited,["earlier"]);
    assert.equal(await Product.countDocuments(),2);
    await models.Job.deleteOne({_id:delayed._id});
    console.log("PASS expired sitemap batch requeued at saved cursor without activating stale offers.");
    // A deployment delayed consumption. Retire this job and let the
    // inventory scheduler refresh rather than publishing stale observations.
    const expired = await enqueue(c._id);
    await tick(reader, "inventory");
    await models.Job.updateOne({ _id: expired._id }, { $set: { observedAt: new Date(0) } });
    await tick(reader, "pricing");
    assert.equal((await models.Job.findById(expired._id)).active, false);
    assert.ok((await models.Connection.findById(c._id)).nextRun <= Date.now());
    await tick(reader, "inventory");
    await finish(await models.Job.findOne({ connection: c._id, active: true }));
    const ops = require("../../utils/partner/operators");
    await Promise.all(["inventory", "pricing"].map(name => ops.pulse(name,true)));
    const report = await ops.overview();
    assert.equal(report.inventory.status, "Active");
    assert.equal(report.pricing.status, "Active");
    assert.equal(report.counts.visible, 2);
    assert.equal(report.counts.purchasable, 2);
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
    // A product validation error must roll back its own writes only. Check
    // overlapping identities, a later MRP and deliberate exclusions in one run.
    rows = Array.from({ length: 31 }, (_, i) => item("batch-" + i));
    delete rows[3].mrp;
    delete rows[4].mrp;
    rows[8].variants[1].stock = 1000000;
    rows.splice(12, 0, { ...rows[9], url: rows[9].url + "?utm_source=sale" });
    const firstBatch = await finish(await enqueue(c._id, "import"), 1);
    assert.equal(firstBatch.discovered, 31);
    assert.equal(firstBatch.failed, 1);
    assert.equal(firstBatch.review, 2);
    assert.equal(firstBatch.published, 28);
    assert.equal(await Product.countDocuments({ name: /^Product batch-/ }), 30);
    assert.equal(await models.Audit.countDocuments({ job: firstBatch._id, type: "imported" }), 30);
    assert.equal(await models.Audit.countDocuments({ job: firstBatch._id, type: "first-activation" }), 28);
    await models.Listing.updateOne(
      { connection: c._id, externalId: "batch-4" },
      { $set: { publicationHold: true, publicationState: "excluded" } },
    );
    rows[8] = item("batch-8");
    rows[3].mrp = 2500;
    rows[4].mrp = 2500;
    const nextBatch = await finish(await enqueue(c._id));
    assert.equal(nextBatch.failed, 0);
    assert.equal(nextBatch.published, 2);
    assert.equal(nextBatch.repaired, 1);
    assert.equal(nextBatch.review, 1);
    assert.equal(await models.Failure.countDocuments({ connection: c._id, open: true }), 0);
    const stable = await finish(await enqueue(c._id));
    assert.equal(stable.skipped, 30);
    assert.equal(stable.published, 0);
    assert.equal(stable.review, 1);
    assert.equal(await Product.countDocuments({ name: /^Product batch-/ }), 31);
    assert.equal(await models.Audit.countDocuments({ job: stable._id }), 0);
    console.log("PASS batch rollback, duplicate source rows, late MRP, excluded product, recovery and unchanged replay.");

    rows[2].mrp = 700;
    await finish(await enqueue(c._id));
    const suppressed = await Product.findOne({name:"Product batch-2"});
    assert.equal(suppressed.isActive,false);
    rows[2].mrp = 2500;
    await finish(await enqueue(c._id));
    assert.equal((await Product.findById(suppressed._id)).isActive,true);
    console.log("PASS a new lower MRP withdraws a listing and recovery requires a compliant supplier price.");

    // An approved, still-fresh subset can span pages. Its verification times
    // must not advance, even when every selected row is fixed and published.
    rows = Array.from({ length: 28 }, (_, i) => item("held-" + i));
    for (const row of rows) delete row.mrp;
    await models.Connection.updateOne({ _id: c._id }, { $set: { repairEnabled: true } });
    assert.equal((await finish(await enqueue(c._id, "import"))).review, 28);
    const query = { connection: c._id, externalId: /^held-/ };
    const heldRows = () => models.Listing.find(query).sort({ _id: 1 }).lean();
    const drafts = await heldRows();
    const scope = drafts.slice(0, 27).map((row) => row._id);
    const verifiedMrps = Object.fromEntries(rows.map((row) => ["p_" + row.id, 2500]));
    await models.Connection.updateOne({ _id: c._id }, { $set: { verifiedMrps } });
    offline = true;
    const approved = await finish(await models.Job.create({
      connection: c._id,
      mode: "publish",
      remaining: true,
      existingOnly: true,
      scope,
      expected: scope.length,
      status: "queued",
      active: true,
      due: new Date(),
    }));
    assert.equal(approved.published, scope.length);
    assert.equal(approved.repaired, scope.length);
    assert.equal(approved.discovered, scope.length);
    assert.equal(await Product.countDocuments({ name: /^Product held-/, isActive: true }), scope.length);
    assert.deepEqual((await heldRows()).map((r) => r.lastVerified), drafts.map((r) => r.lastVerified));
    const { health,checkPhoto } = require("../../utils/partner/health");
    const totals = await health();
    assert.equal(totals.activeImports,await Product.countDocuments({isActive:true,partnerListing:{$exists:true}}));
    assert.equal(totals.missingListing,0);
    await checkPhoto(Date.now(),async()=>{ throw Error("Unsupported image host"); });
    console.log("PASS two approved pages published without reimport or verification timestamp changes.");
    await require("./partner-reconsider.cjs")(supplier);
    await require("./partner-options.cjs")(supplier);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
