"use strict";
const assert = require("node:assert/strict");
const { Connection, Listing, Job } = require("../../models/PartnerImport");
const Product = require("../../models/Product");
const { enqueue, tick } = require("../../utils/partner/worker");
const { verifyPartnerItems } = require("../../utils/partner/checkout");

// Synthetic brand and MRP declarations on the disposable local database.
module.exports = async function variantActivation(supplier) {
  const origin = "https://fixture-options.gymdrobe.com";
  const source = await Connection.create({
    platform: "shopify", origin, supplier, repairEnabled: true, statusSales: true,
    priceMode: "smart99", currency: "INR", autoPublish: true, releaseWhenReady: true,
    syncStock: true, syncPrice: true, dispatchConfirmed: true, interval: 0,
    logoCheckedAt: new Date(),
    cataloguePermission: { origin, supplier, showPending: true, approvedAt: new Date(), approvedBy: supplier },
  });
  const item = {
    id: 123, title: "Flagship Straight Fit Trackpants", product_type: "Joggers",
    vendor: "Fixture Options", handle: "flagship",
    images: [{ src: origin + "/black.jpg" }], options: [{ name: "Colour" }, { name: "Size" }],
    variants: ["S", "M", "L", "XL"].map((size, i) => ({
      id: 41+i, product_id: 123, sku: "B-" + size, option1: "Black", option2: size,
      available: i >= 2, price: "799.00", price_currency: "INR",
    })),
  };
  const reader = async (_, url) => {
    const path = new URL(url, origin).pathname;
    const body = path === "/robots.txt" ? "User-agent: *\nAllow: /" :
      path === "/products.json" ? { products: [item] } :
      path === "/products/flagship.json" ? { product: item } :
      path === "/products/flagship.js" ?
        { ...item, variants: item.variants.map(v => ({ ...v, price: 79900 })) } : "<html></html>";
    return {
      buffer: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
      type: path === "/robots.txt" ? "text/plain" : typeof body === "string" ? "text/html" : "application/json",
    };
  };
  const connection = source._id;
  let original;
  const sync = async (verifiedMrps, gainedProducts = 0, gainedVariants = 0) => {
    await Connection.updateOne({ _id: connection }, { $set: { verifiedMrps } });
    const id = (await enqueue(connection, "sync"))._id;
    for (let i = 0; i < 30; i++) {
      const job = await Job.findById(id);
      if (!job.active) {
        assert.equal(job.failed, 0, job.issues.join(", "));
        const scan = require("../../utils/partner/scanProgress").snapshot(source, job);
        assert.equal(scan.complete, true);
        assert.equal(scan.inspectedProducts, 1);
        assert.equal(scan.inspectedVariants, 4);
        assert.equal(scan.activatedProducts, gainedProducts);
        assert.equal(scan.activatedVariants, gainedVariants);
        assert.ok(scan.elapsedMs > 0 && scan.productsPerMinute > 0);
        const row = await Listing.findOne({ connection }).lean();
        assert.ok(row?.product, row?.problem || job.issues.join(", "));
        original ??= String(row.product);
        assert.equal(String(row.product), original);
        assert.equal(row.inventory.options.length, 4);
        assert.equal(row.source.variants.length, 4);
        assert.equal(row.mrpMissing, !verifiedMrps.p_123);
        return Product.findById(original).select("+partnerListing").lean();
      }
      await Job.updateOne({ _id: id }, { $set: { due: new Date(0) } });
      await tick(reader);
    }
    throw Error("Option sync did not finish");
  };
  const buy = (product, size) => verifyPartnerItems([{
    product: product._id, selectedColor: "Black", selectedSize: size, price: 899, quantity: 1,
  }], [product], reader);
  assert.equal((await sync({})).catalogueOnly, true);
  const partial = await sync({ v_43: 999 }, 1, 1);
  assert.equal(partial.isActive, true);
  assert.equal(partial.catalogueOnly, false);
  assert.equal(partial.price, 899);
  assert.equal(partial.stock, 0);
  assert.deepEqual(partial.sizes, ["L"]);
  assert.equal(partial.availabilityOptions[0].remaining, 1);
  assert.equal((await buy(partial, "L")).size, 1);
  await assert.rejects(buy(partial, "XL"), { code: "SUPPLIER_RECHECK_REQUIRED" });
  const all = await sync({ p_123: 999 }, 0, 1);
  assert.deepEqual(all.availabilityOptions.map(v => v.remaining), [0,0,1,1]);
  await assert.rejects(buy(all, "M"), { code: "SUPPLIER_RECHECK_REQUIRED" });
  assert.equal((await buy(all, "XL")).size, 1);
  item.variants[0].available = true;
  item.variants[2].available = false;
  const refreshed = await sync({ p_123: 999 }, 0, 1);
  assert.deepEqual(refreshed.availabilityOptions.map(v => v.remaining), [1,0,0,1]);
  assert.equal((await buy(refreshed, "S")).size, 1);
  await assert.rejects(buy(refreshed, "L"), { code: "SUPPLIER_RECHECK_REQUIRED" });
  assert.equal((await sync({})).catalogueOnly, true);
  assert.equal(await Listing.countDocuments({ connection }), 1);
  assert.equal(await Product.countDocuments({ brand: "Fixture Options" }), 1);
  console.log("PASS four-size Shopify preview, exact L coverage, XL rejection, full coverage, restock, sellout and withdrawn MRP.");
};
