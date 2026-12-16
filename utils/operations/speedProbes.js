"use strict";

const mongoose = require("mongoose");
const Product = require("../../models/Product");
const { getVariantStock } = require("../orderInventory");
const { getDiscountedPrice, calculateSubtotal } = require("../orderPricing");
const { probeId } = require("./speedSamples");

const checks = [
  ["home", "Storefront HTML", 1, 2500],
  ["api", "Health API (local)", 1, 800],
  ["product", "Product detail (local)", 5, 800],
  ["search", "Search suggestions (local)", 5, 400],
  ["cart", "Cart HTML and subtotal", 5, 2500],
  ["quote", "Checkout quote (local, PIN 673001)", 10, 6000],
  ["database", "Database ping", 15, 500],
  ["read", "Catalogue database query", 5, 800],
  ["photo", "Catalogue image headers", 60, 2500],
].map(([name,label,intervalMinutes,target]) => ({name,label,intervalMinutes,target}));

function production(env) {
  return !env.GYMDROBE_ENV && env.NODE_ENV !== "test" &&
    (env.RENDER_EXTERNAL_HOSTNAME === "gym-drobe-backend.onrender.com" ||
     env.RENDER_SERVICE_ID === "srv-db29gvflot8c73ecndlg");
}

// The Vite entry in gym-store/index.html mounts React on #app. A 200
// response with an unrelated HTML error page is still a failed probe.
async function storefront(path, read = fetch) {
  if (path !== "/" && path !== "/cart") return false;
  const initial = "https://www.gymdrobe.com" + path;
  const canonical = "https://gymdrobe.com" + path;
  const signal = AbortSignal.timeout(5000);
  for (const url of [initial, canonical]) {
    const response = await read(url, {redirect:"manual", credentials:"omit", signal});
    try {
      if (url === initial && [301,302,307,308].includes(response.status) &&
          response.headers.get("location") === canonical) continue;
      if (!response.ok || !/^text\/html\b/i.test(response.headers.get("content-type") || "")) return false;
      return /<div\b[^>]*\sid\s*=\s*(?:"app"|'app'|app(?=[\s>]))/i.test(await response.text());
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
    }
  }
  return false;
}

async function request(url, options, format, timeout = 5000) {
  const response = await fetch(url, {
    ...options, redirect:"error", credentials:"omit", signal:AbortSignal.timeout(timeout),
  });
  try {
    if (!response.ok) return null;
    const type = response.headers.get("content-type") || "";
    if (format === "image") return type.startsWith("image/");
    if (format === "json" && url.endsWith("/api/products/search-suggestions")) {
      const values = {};
      const timing = response.headers.get("server-timing") || "";
      for (const entry of timing.split(",")) {
        const match = /^(index|rank|cards|search);dur=([0-9]{1,6}(?:\.[0-9]+)?)$/.exec(entry.trim());
        if (match) values[match[1]] = Math.round(Number(match[2]));
      }
      console.info("Performance monitor search (ms)", JSON.stringify(values));
    }
    if (type.includes("application/json")) return await response.json();
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
}

function localApi(path, body, timeout) {
  const port = Number(process.env.PORT || 5000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("No local API");
  const headers = {"x-gymdrobe-probe":probeId};
  if (body) headers["Content-Type"] = "application/json";
  return request("http://127.0.0.1:" + port + "/api/" + path, {
    headers, ...(body ? {method:"POST",body:JSON.stringify(body)} : {}),
  },"json",timeout);
}

// Never issue an arbitrary request to an imported URL or follow redirects.
function photoUrl(raw) {
  if (typeof raw !== "string" || raw.length > 2000) return;
  try {
    const url = new URL(raw, "https://www.gymdrobe.com");
    if (url.username || url.password || url.protocol !== "https:" ||
        url.port || url.hash || /%2f|%5c/i.test(url.pathname)) return;
    const permitted = {
      "cdn.shopify.com": /^\/s\/files\//,
      "res.cloudinary.com": /^\/[\w-]+\/image\/upload\//,
      "www.gymdrobe.com": /^\/(?:images|assets|products)\//,
      "coitonic.com": /^\/cdn\/shop\/(?:products|files)\//,
    };
    if (!Object.hasOwn(permitted,url.hostname) || !permitted[url.hostname].test(url.pathname))
      return;
    url.search = "";
    return url.href;
  } catch { return; }
}

function itemFor(rows) {
  for (const p of rows) {
    if (p.catalogueOnly || p.purchasable === false || p.delivery?.available === false) continue;
    const sizes = p.sizes?.length ? p.sizes : [""];
    const colors = p.colors?.length ? p.colors : [""];
    if (sizes.length * colors.length > 1024) continue;
    for (const selectedColor of colors) for (const selectedSize of sizes) {
      if (!getVariantStock(p, selectedSize, selectedColor)) continue;
      const price = getDiscountedPrice(p,selectedSize,selectedColor);
      if (!Number.isFinite(price) || price <= 0) continue;
      return {price,item:{id:String(p._id),selectedSize,selectedColor,quantity:1}};
    }
  }
}

function probes() {
  // Share one small projection for this pass only. A preview or a missing
  // quantity is never turned into checkout inventory by the health check.
  let catalogue;
  const rows = () => catalogue ||= Product.find({
    isActive:true, catalogueOnly:{$ne:true}, stockStatus:{$in:["in-stock","low-stock"]},
  }).select("image images price sizes colors variants discount variantPrices stock " +
    "availabilityOptions delivery.available").limit(12).maxTimeMS(2000).lean().exec();
  return {
    home: () => storefront("/"),
    async api() { return (await localApi("health"))?.success === true; },
    async product() {
      const [row] = await rows();
      if (!row) return false;
      const result = await localApi("products/" + row._id + "?view=detail");
      return !!result?.success && String(result.product?._id || result.product?.id) === String(row._id);
    },
    async search() {
      const body = await localApi("products/search-suggestions",{term:"shirt"});
      return body?.success && Array.isArray(body.result?.matches);
    },
    async cart() {
      const sample = itemFor(await rows());
      return !!sample && calculateSubtotal([{price:sample.price,quantity:1}]) === sample.price &&
        storefront("/cart");
    },
    async quote() {
      const sample = itemFor(await rows());
      if (!sample) return false;
      // Same public read-only endpoint as checkout. No guest session, order,
      // inventory hold, payment, external checkout or personal information.
      const result = await localApi("payments/checkout/quote", {
        items:[sample.item], pincode:"673001", paymentMethod:"razorpay", deliveryMethod:"standard",
      },12000);
      const q = result?.quote;
      return result?.success && q?.inventoryReserved === false && q.checkoutPaymentAvailable &&
        q.deliveryReview?.available && q.pricing?.currency === "INR" && q.pricing.finalTotal > 0;
    },
    async database() {
      return (await mongoose.connection.db.command({ping:1}, {timeoutMS:3000})).ok === 1;
    },
    // Reuse the same bounded read as the other five-minute probes.
    async read() { return Array.isArray(await rows()); },
    async photo() {
      const allowed = (await rows()).flatMap(p => [p.image,...(p.images || [])])
        .map(photoUrl).filter(Boolean);
      if (!allowed.length) return null;
      return !!(await request(allowed[Math.floor(Date.now()/3600000) % allowed.length],{method:"HEAD"},"image"));
    },
  };
}

module.exports = {checks, probes, itemFor, photoUrl, production, storefront};
