"use strict";
// Run with an isolated loopback replica set under PARTNER_TEST_PORT.
// Optionally pass the path to an existing Shopify products JSON snapshot.
// No external catalogue request, real payment, supplier purchase or user data.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { once } = require("node:events");
const mongoose = require("mongoose");
const express = require("express");
const jwt = require("jsonwebtoken");
const { shippingAddress } = require("../../tests/fixtures/marketplace-data.cjs");

const port = Number(process.env.PARTNER_TEST_PORT || 27157);
assert.ok(Number.isSafeInteger(port) && port > 0 && port < 65536);
const dbName = "gymdrobe_fixture_drift_" + crypto.randomBytes(8).toString("hex");
const lavender = process.argv[2] === "--lavender" ? require("./lavender-activation.cjs") : null;
const targetId = lavender ? 46202429702191 : 46162888359983,
  productId = lavender ? 8479083561007 : 8470520397871;
const origin = "https://fixture-drift.gymdrobe.com";
function sample() {
  if (lavender) return lavender.sample(origin, productId);
  if (process.argv[2]) {
    const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const row = (data.products || data).find((v) => v.id === productId);
    assert.ok(row, "Expected the saved Drift product");
    return row;
  }
  return {
    id: productId,
    title: "Drift Oversize Waffle Tank",
    vendor: "Fixture",
    product_type: "Stringer",
    handle: "drift-oversize-waffle-tank",
    options: [{ name: "Color" }, { name: "Size" }],
    images: [{ src: origin + "/grey.jpg" }],
    variants: ["S", "M"].map((size, i) => ({
      product_id: productId,
      id: i ? targetId : 46162888327215,
      sku: i ? "DWFT1640303" : "DWFT1640302",
      option1: "Grey",
      option2: size,
      available: true,
      price: "699.00",
    })),
  };
}
const item = sample();
const target = item.variants.find((v) => v.id === targetId);
assert.deepEqual(
  [target.sku, target.option1, target.option2, target.available, Number(target.price)],
  lavender ? ["EML2292103", "Lavender", "M", true, 1099] : ["DWFT1640303", "Grey", "M", true, 699],
);
const productPath = "/products/" + item.handle;
let extraProduct;
async function reader(_, url) {
  const path = new URL(url, origin).pathname;
  let data;
  if (path === "/robots.txt") data = "User-agent: *\nAllow: /";
  else if (path === "/products.json") data = { products: extraProduct ? [item, extraProduct] : [item] };
  else if (path === productPath) data = lavender ? lavender.page() : "<html></html>";
  else if (path === productPath + ".json")
    data = {
      product: { ...item, variants: item.variants.map((v) => ({ ...v, price_currency: "INR" })) },
    };
  else if (path === productPath + ".js")
    data = {
      ...item,
      variants: item.variants.map((v) => ({ ...v, price: Math.round(Number(v.price) * 100) })),
    };
  else throw Error("Unexpected source path " + path);
  return {
    buffer: Buffer.from(typeof data === "string" ? data : JSON.stringify(data)),
    type:
      path === "/robots.txt"
        ? "text/plain"
        : typeof data === "string"
          ? "text/html"
          : "application/json",
  };
}
// Install boundary doubles before loading the worker or payment controller.
process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
const gateway = require("../../tests/helpers/marketplaceGateway.cjs")();
const access = require("../../utils/partner/access");
access.read = reader;
const { Connection, Listing, Job } = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const Supplier = require("../../models/Supplier");
const User = require("../../models/User");
const Order = require("../../models/Order");
const { enqueue, tick } = require("../../utils/partner/worker");
let server;
async function run() {
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + dbName + "?directConnection=true", {
    serverSelectionTimeoutMS: 5000,
  });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(hello.setName && hello.isWritablePrimary && hello.hosts.length === 1);
  await Promise.all(
    [User, Order, Supplier, Product, Connection, Listing, Job].map((m) => m.init()),
  );
  const customer = await User.create({
    name: "Fixture Customer",
    email: "drift@example.test",
    password: crypto.randomBytes(18).toString("hex"),
  });
  const token = jwt.sign(
    { userId: String(customer._id), authVersion: customer.authVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: "10m" },
  );
  const app = express();
  app.use(express.json());
  app.use("/api/payments", require("../../routes/paymentRoutes"));
  app.use("/api/products", require("../../routes/productRoutes"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port + "/api/payments";
  const post = async (path, body) => {
    const res = await fetch(base + path, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json()) };
  };
  const supplier = new mongoose.Types.ObjectId();
  await Supplier.collection.insertOne({
    _id: supplier,
    name: "Fixture supplier",
    status: "active",
    verification: { status: "verified" },
    fulfillment: { dispatchToCustomer: true },
  });
  const source = await Connection.create({
    origin,
    platform: "shopify",
    supplier,
    repairEnabled: true,
    statusSales: true,
    priceMode: "smart99",
    currency: "INR",
    autoPublish: true,
    releaseWhenReady: true,
    syncStock: true,
    syncPrice: true,
    dispatchConfirmed: true,
    interval: 0,
    mrpRequired: true,
    logoCheckedAt: new Date(),
    cataloguePermission: {
      origin,
      supplier,
      showPending: true,
      approvedAt: new Date(),
      approvedBy: supplier,
    },
  });
  let product;
  async function publicDetail() {
    const res = await fetch(new URL("/api/products/" + product._id + "?view=detail", base), {
      redirect: "error",
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.product.id, String(product._id));
    assert.doesNotMatch(
      JSON.stringify(data.product),
      /"(?:supplier|purchaseCost|supplierAmount|sourceUnitPaise|estimatePaise)":/,
    );
    return data.product;
  }
  const handlers = new Map();
  require("../../routes/repairRoutes")(
    { post(path, fn) { handlers.set(path, fn); } }, fn => fn, message => Error(message),
  );
  const activate = () => handlers.get("/repair/activate")({
    body: { source: String(source._id), revision: source.configurationRevision },
    user: { _id: supplier },
  });
  async function sync({ activatedVariants, queuedJob } = {}) {
    let id = queuedJob;
    if (!id && activatedVariants == null) id = (await enqueue(source._id, "sync"))._id;
    else if (!id) {
      // An unsaved review cannot supply evidence or be overwritten.
      const snapshot = await Listing.findOne({ connection: source._id }).lean();
      const raw = { ...snapshot.source, variants: snapshot.source.variants.map(v => ({ ...v, mrp: 1999 })) };
      await Listing.updateOne({ _id: snapshot._id }, { $set: { prepared: { raw } } });
      const queued = await activate();
      const duplicate = await activate();
      assert.equal(queued.joined, false);
      assert.equal(duplicate.joined, true);
      assert.equal(String(queued.job), String(duplicate.job));
      id = queued.job;
      // Simulate a new supplier listing discovered during live activation.
      extraProduct = {
        ...item, id: 9998, handle: "unapproved", title: "Unapproved test leggings",
        variants: [{ ...item.variants[0], product_id: 9998, id: 9999, sku: "UNAPPROVED" }],
      };
    }
    for (let i = 0; i < 25; i++) {
      const job = await Job.findById(id);
      if (!job.active) {
        assert.equal(job.failed, 0, job.issues.join(", "));
        if (activatedVariants != null) {
          extraProduct = undefined;
          assert.equal(job.mode, "activate");
          assert.equal(job.activatedVariants, activatedVariants, JSON.stringify(job));
          assert.equal(job.outOfScope, 1, JSON.stringify(job));
          assert.equal(await Listing.countDocuments({ connection: source._id }), 1);
        }
        const row = await Listing.findOne({ connection: source._id }).lean();
        assert.ok(row?.product, row?.problem || job.issues.join(", "));
        if (activatedVariants != null) assert.equal(row.prepared.raw.variants[0].mrp, 1999);
        assert.equal(row.externalId, String(productId));
        assert.equal(row.source.variants.length, item.variants.length);
        if (product) assert.equal(String(product._id), String(row.product));
        product = await Product.findById(row.product).lean();
        return row;
      }
      await Job.updateOne({ _id: id }, { $set: { due: new Date(0) } });
      await tick(reader);
    }
    throw Error("Sync did not finish");
  }
  if (lavender) {
    await lavender.verify({
      item, sync, publicDetail, post, shippingAddress, product: () => product,
    });
    const queued = await activate();
    await Connection.updateOne({ _id: source._id }, { $inc: { configurationRevision: 1 } });
    await tick(reader);
    const stale = await Job.findById(queued.job);
    assert.equal(stale.active, false);
    assert.equal(stale.status, "needs-review");
    assert.equal(stale.discovered, 0);
    assert.deepEqual((await Product.findById(product._id).lean()).sizes, ["M"]);
    console.log("PASS stale authorization stopped before any catalogue changes. Private draft preserved.");
    return;
  }
  // Use the same importer handler, persisted supplier rules, populated
  // products and recovery events as the administrator's review.
  const review = (mrps = "") => handlers.get("/repair/preview")({
    body: { source: source._id, mrps }, user: { _id: supplier },
  });
  const held = await sync();
  assert.equal(product.catalogueOnly, true);
  assert.equal(held.mrpMissing, true);
  const mrps = "v_" + targetId + ",999";
  const pending = await review(mrps);
  const draft = pending.salesReadiness;
  assert.equal(pending.candidates, 1);
  assert.equal(pending.rows[0].mrpVerified, false);
  assert.equal(pending.rows[0].verifiedVariants, 1);
  assert.equal(pending.rows[0].shoppableVariants, 0);
  assert.equal(pending.rows[0].missingVariants, item.variants.length - 1);
  assert.equal(pending.rows[0].variants.find(v => v.sku === target.sku).mrp, 999);
  assert.equal((await review()).candidates, 0);
  assert.equal(draft.shoppable, 0);
  assert.equal(draft.inStockRestricted, 1);
  assert.equal(draft.missingVariants, item.variants.length);
  assert.equal(draft.verifiedVariants, 0);
  assert.equal(draft.recovered.today, 0);
  const preview = await publicDetail();
  assert.equal(preview.purchasable, false);
  assert.equal(
    preview.previewStatus.options.find((v) => v.color === "Grey" && v.size === "M").state,
    "available",
  );
  const order = {
    checkoutToken: crypto.randomUUID(),
    paymentMethod: "razorpay",
    deliveryMethod: "standard",
    shippingAddress,
    items: [{ id: String(product._id), selectedColor: "Grey", selectedSize: "M", quantity: 1 }],
  };
  const quote = (body = order) => post("/checkout/quote", body);
  const start = (body = order) => post("/razorpay/order", body);
  const blocked = (resp, code) => {
    assert.ok([400, 404, 409].includes(resp.status), JSON.stringify(resp));
    if (code) assert.equal(resp.code, code, JSON.stringify(resp));
  };
  const success = (resp) => assert.equal(resp.status, 200, JSON.stringify(resp));
  blocked(await quote());
  blocked(await start({ ...order, expectedTotal: 799 }), "PRODUCT_UNAVAILABLE");
  assert.equal(await Order.countDocuments(), 0);
  assert.equal(gateway.orders.size, 0);
  console.log(
    "PASS Missing MRP held in preview. Quote and payment order blocked.",
    item.variants.length,
    "source variants.",
  );
  // This price declaration is fictional and confined to the disposable fixture.
  const submit = value => handlers.get("/repair/apply")({
    body: { source: source._id, mrps: value, token: pending.token, confirm: true, publish: true },
    user: { _id: supplier },
  });
  await assert.rejects(submit(mrps.replace("999", "899")), /changed/i);
  const queued = await submit(mrps);
  await sync({ queuedJob: queued.job });
  assert.equal(product.isActive, true);
  assert.equal(product.catalogueOnly, false);
  assert.equal(product.price, 799);
  assert.equal(product.availabilityOptions.length, 1);
  assert.equal(product.availabilityOptions[0].remaining, 1);
  const activated = await review();
  const applied = activated.salesReadiness;
  assert.equal(activated.mrp.shoppableVariants, 1);
  assert.equal(activated.rows[0].shoppableVariants, 1);
  assert.deepEqual(activated.rows[0].variants.filter(v => v.shoppable).map(v => v.sku), [target.sku]);
  assert.equal(applied.shoppable, 1);
  assert.equal(applied.inStockRestricted, 0);
  assert.equal(applied.missingVariants, item.variants.length - 1);
  assert.equal(applied.verifiedVariants, 1);
  assert.equal(applied.recovered.today, 1);
  console.log("PASS applied MRP report excludes drafts and counts only a real storefront recovery.");
  const active = await publicDetail();
  assert.equal(active.price, 799);
  assert.deepEqual(active.colors, ["Grey"]);
  assert.deepEqual(active.sizes, ["M"]);
  assert.equal(active.availabilityOptions[0].remaining, 1);
  assert.equal(active.variantPrices[0].customerUnitAmount, 79900);
  const checked = await quote();
  success(checked);
  assert.equal(checked.quote.items[0].price, 799);
  order.expectedTotal = checked.quote.pricing.finalTotal;
  blocked(await quote({ ...order, items: [{ ...order.items[0], selectedSize: "S" }] }));
  const cod = await start({
    ...order,
    checkoutToken: crypto.randomUUID(),
    paymentMethod: "cod-partial",
  });
  blocked(cod, "MANUAL_PREPAID_REQUIRED");
  assert.equal(gateway.orders.size, 0);
  console.log(
    "PASS Simulated variant MRP activated only Grey M at ₹799. S blocked. COD advance refused under manual prepaid policy.",
  );
  target.available = false;
  blocked(await start(order), "SUPPLIER_RECHECK_REQUIRED");
  assert.equal(gateway.orders.size, 0);
  assert.equal(await Order.countDocuments(), 0);
  target.available = true;
  success(await start(order));
  success(await start(order));
  assert.equal(gateway.orders.size, 1);
  assert.equal(await Order.countDocuments(), 1);
  const id = [...gateway.orders.keys()][0];
  const proof = { ...gateway.capture(id), checkoutToken: order.checkoutToken };
  success(await post("/razorpay/verify", proof));
  success(await post("/razorpay/verify", proof));
  const paid = await Order.findOne({ checkoutToken: order.checkoutToken })
    .select("+items.sourcing")
    .lean();
  assert.equal(paid.payment.status, "paid");
  assert.equal(paid.status, "confirmed");
  assert.equal(paid.metadata.inventoryReserved, true);
  assert.equal(paid.items.length, 1);
  const [line] = paid.items;
  assert.deepEqual(
    [line.sku, line.selectedColor, line.selectedSize, line.quantity, line.price],
    [target.sku, "Grey", "M", 1, 799],
  );
  assert.equal(line.sourcing.variantId, String(targetId));
  assert.equal(line.sourcing.sourceUnitPaise, 69900);
  assert.equal(line.sourcing.manualRetail, true);
  assert.equal(gateway.payments.size, 1);
  assert.equal(gateway.refunds.size, 0);
  assert.equal(await Order.countDocuments(), 1);
  console.log(
    "PASS Simulated Razorpay checkout and replay, one paid order, SKU",
    line.sku,
    "variant",
    line.sourcing.variantId,
  );
  const after = await Product.findById(product._id).lean();
  assert.equal(after.availabilityOptions[0].remaining, 0);
  const consumed = await review();
  assert.equal(consumed.mrp.shoppableVariants, 0);
  assert.ok(consumed.rows[0].variants.find(v => v.sku === target.sku)
    .blockers.includes("One-unit allowance reserved"));
  await sync();
  assert.equal(
    product.availabilityOptions.find((v) => v.color === "Grey" && v.size === "M").remaining,
    0,
  );
  blocked(await start({ ...order, checkoutToken: crypto.randomUUID() }), "PRODUCT_UNAVAILABLE");
  target.available = false;
  await sync();
  blocked(await quote());
  assert.equal(gateway.orders.size, 1);
  assert.equal(await Order.countDocuments(), 1);
  assert.equal(await Listing.countDocuments(), 1);
  assert.equal(await Product.countDocuments(), 1);
  console.log(
    "PASS Pre-payment sellout prevented payment. Local allowance stayed consumed through refresh. Sold-out item rejected. No duplicate listing or order.",
  );
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    server?.close();
    gateway.restoreFetch();
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === dbName)
      await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
