"use strict";

// Private catalogue inspection only. The caller has already checked the
// source policy and fetched the anonymous HTML. No separate browser fetch.
const { secureUrl } = require("./access");
const { restrictedPrice } = require("./pricing");
const csp = [
  "sandbox allow-scripts", "default-src 'none'", "script-src 'unsafe-inline'",
  "script-src-attr 'none'", "connect-src 'none'", "form-action 'none'",
  "base-uri 'none'", "frame-src 'none'", "worker-src 'none'", "object-src 'none'",
].join("; ");

function approved(html, url, source) {
  return process.env.PARTNER_RENDERER_ISOLATED === "true" &&
    process.env.PARTNER_IMPORT_EMBEDDED !== "true" &&
    source?.awaitingPublication === true && !source.paused && !source.credential && !source.feed &&
    typeof html === "string" && Buffer.byteLength(html) <= 2_000_000 &&
    /<script\b/i.test(html) && typeof url === "string" &&
    secureUrl(url, source.origin) === url && !new URL(url).search &&
    (process.env.PARTNER_RENDERER_ORIGINS || "").split(",").some(entry =>
      entry.trim() === source.origin && entry.trim() === new URL(url).origin);
}

async function render(browser, html, url) {
  const context = await browser.newContext({
    offline: true, serviceWorkers: "block", acceptDownloads: false, permissions: [],
  });
  context.setDefaultTimeout(3000);
  await context.routeWebSocket("**/*", socket => socket.close());
  const page = await context.newPage();
  let supplied = false;
  let moved = false;
  context.on("page", () => { moved = true; });
  page.on("framenavigated", frame => {
    if (frame !== page.mainFrame() || frame.url() !== url) moved = true;
  });
  await context.route("**/*", async route => {
    const req = route.request();
    if (supplied || req.url() !== url || req.method() !== "GET" ||
        !req.isNavigationRequest() || req.frame() !== page.mainFrame()) {
      if (req.isNavigationRequest()) moved = true;
      return route.abort();
    }
    supplied = true;
    return route.fulfill({
      status: 200, contentType: "text/html; charset=utf-8", body: html,
      headers: { "Content-Security-Policy": csp, "X-DNS-Prefetch-Control": "off",
        "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
    });
  });
  await page.goto(url, { waitUntil: "load" });
  // A bounded window for inline hydration. Never wait for remote assets.
  await page.waitForTimeout(300);
  const data = await page.evaluate(() => {
    const links = document.querySelectorAll('link[rel~="canonical" i]');
    const scripts = document.querySelectorAll('script[type="application/ld+json" i]');
    if (links.length !== 1 || !scripts.length || scripts.length > 12) return null;
    const blocks = [];
    let remaining = 250_000;
    for (const script of scripts) {
      const text = script.textContent;
      remaining -= text.length;
      if (remaining < 0) return null;
      blocks.push(text);
    }
    return { href: links[0].getAttribute("href"), blocks };
  });
  if (!supplied || moved || page.url() !== url) return null;
  return data;
}

function parse(data, url, source, structured) {
  const matches = value => typeof value === "string" && value.trim().length > 0 &&
    new URL(value, url).href === url;
  if (!data || !matches(data.href) || !Array.isArray(data.blocks) ||
      data.blocks.length > 12 || data.blocks.some(block =>
        typeof block !== "string" || block.length > 250_000)) return [];
  const products = data.blocks.flatMap(block => [].concat(JSON.parse(block))
    .flatMap(node => [].concat(node?.["@graph"] || node)))
    .filter(node => [].concat(node?.["@type"]).includes("Product"));
  if (products.length !== 1) return [];
  const p = products[0];
  const offers = [].concat(p.offers);
  const offer = offers[0];
  if (!matches(p.url) || p.isVariantOf || p.hasVariant ||
      !(p.productID || p.sku) ||
      [p.productID, p.sku].some(v => v != null &&
        (typeof v !== "string" || !v.trim() || v.length > 180)) ||
      offers.length !== 1 || offer?.["@type"] !== "Offer" ||
      (offer.url != null && !matches(offer.url)) ||
      (offer.sku != null && offer.sku !== p.sku) ||
      offer.priceSpecification || offer.priceCurrency !== "INR" ||
      !["number", "string"].includes(typeof offer.price) ||
      !/^\d{1,8}(?:\.\d{1,2})?$/.test(String(offer.price)) ||
      Number(offer.price) <= 0 || restrictedPrice(p, offer)) return [];
  const block = JSON.stringify(p).replaceAll("<", "\\u003c");
  const [row] = structured('<script type="application/ld+json">' + block + '</script>', url);
  if (typeof row?.name !== "string" || !row.name.trim() ||
      [row.description, row.brand, row.category].some(v => v != null && typeof v !== "string") ||
      row.unsupported || row.url !== url || !require("./offers").active(row, {}) ||
      !row.images.length || row.images.some(i =>
        typeof i !== "string" || !i.trim() || !secureUrl(i, source.origin))) return [];
  // Never retain inferred MRP, seller authorization, stock or discount claims.
  return [{
    id: row.id, url, sku: row.sku, name: row.name, description: row.description,
    brand: row.brand, category: row.category, images: row.images,
    sourcePrice: row.sourcePrice, currency: row.currency,
    renderedDraft: true, fulfillmentReady: false, publicationRestricted: true,
  }];
}

async function inspect(html, url, source, structured) {
  let browser, timer;
  try {
    if (!approved(html, url, source) || structured(html, url).length) return [];
    const { chromium } = require("playwright"); // optional, provisioned on isolated worker only
    browser = await chromium.launch({
      headless: true, chromiumSandbox: true, timeout: 5000,
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      args: ["--host-resolver-rules=MAP * ~NOTFOUND", "--disable-background-networking",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    const data = await Promise.race([
      render(browser, html, url),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 4500); }),
    ]);
    return parse(data, url, source, structured);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (browser) await browser.close().catch(() => {});
  }
}

module.exports = { inspect };
