"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { inspect } = require("../utils/partner/renderedPage");
const { structured } = require("../utils/partner/adapters");

const origin = "https://catalogue.example.test";
const url = origin + "/products/demo";
const source = { origin, awaitingPublication: true };
const product = {
  "@type": "Product", productID: "item-10", sku: "sku-10", url, name: "Local test item",
  image: origin + "/demo.jpg", description: "Test only",
  offers: { "@type": "Offer", price: "599.00", priceCurrency: "INR", url,
    availability: "https://schema.org/InStock", inventoryLevel: { value: 10 }, mrp: 1099 },
};
function documentFor(item = product, href = url, before = "") {
  return `<!doctype html><link rel="canonical" href="${href}"><body>${before}
    <script>
      const data = document.createElement('script');
      data.type = "application/ld+json";
      data.textContent = JSON.stringify(${JSON.stringify(item)});
      document.head.append(data);
    </script></body>`;
}
function configure(t, env = {}) {
  for (const [key, value] of Object.entries({
    PARTNER_RENDERER_ISOLATED: "true", PARTNER_RENDERER_ORIGINS: origin,
    PARTNER_IMPORT_EMBEDDED: "false", ...env,
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous == null) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
}
test("only explicitly approved, private, anonymous HTML is eligible", async t => {
  let calls = 0;
  const parser = () => { calls++; return []; };
  const check = async (overrides = {}, at = url, html = documentFor()) => {
    assert.deepEqual(await inspect(html, at, { ...source, ...overrides }, parser), []);
  };
  configure(t, { PARTNER_RENDERER_ISOLATED: undefined });
  await check();
  process.env.PARTNER_RENDERER_ISOLATED = "true";
  process.env.PARTNER_IMPORT_EMBEDDED = "true";
  await check();
  process.env.PARTNER_IMPORT_EMBEDDED = "false";
  for (const origins of ["", "*", origin + ".evil.test", "https://example.test"]) {
    process.env.PARTNER_RENDERER_ORIGINS = origins;
    await check();
  }
  process.env.PARTNER_RENDERER_ORIGINS = origin;
  for (const at of [url.replace("https:", "http:"), url.replace("//", "//user@"), url + "#id", url + "?token=private", origin + ".evil.test/item"])
    await check({}, at);
  for (const overrides of [{ paused: true }, { credential: "private" }, { feed: "/feed" }, { awaitingPublication: false }])
    await check(overrides);
  await check({}, url, "<script>" + "a".repeat(2_000_000));
  assert.equal(calls, 0);
  assert.deepEqual(await inspect(documentFor(), url, source, () => [product]), []);
});

const binary = process.env.GYMDROBE_TEST_RENDER_BROWSER;
test("offline browser inspects local hydration only, returning a private draft", {
  skip: !binary && "Requires an explicit test-only Chromium executable and Playwright",
}, async t => {
  configure(t);
  const { chromium } = require("playwright");
  const launch = chromium.launch.bind(chromium);
  // Synthetic test documents only. The production helper must always request the sandbox.
  const launched = [];
  const observed = [];
  t.mock.method(chromium, "launch", async options => {
    assert.equal(options.chromiumSandbox, true);
    assert.deepEqual(Object.keys(options.env).sort(), ["LANG", "PATH"]);
    const browser = await launch({ ...options, executablePath: binary, chromiumSandbox: false,
      env: { ...options.env, HOME: require("node:os").tmpdir(), TMPDIR: require("node:os").tmpdir() } });
    const create = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async config => {
      launched.push(config);
      const context = await create(config);
      context.on("requestfinished", request => observed.push(request.url()));
      return context;
    });
    return browser;
  });
  const attempts = `<script src="/blocked.js"></script>
    <form action="/blocked"><input name="hello" value="world"></form>
    <script>
      function unexpected() { document.querySelector('link').remove() }
      fetch("/blocked").then(unexpected, () => {});
      const ws = new WebSocket("wss://catalogue.example.test/blocked");
      ws.onopen = unexpected;
      document.forms[0].submit();
    </script>`;
  const rows = await inspect(documentFor(product, url, attempts), url, source, structured);
  assert.equal(rows.length, 1);
  assert.deepEqual(observed, [url]);
  assert.equal(launched[0].offline, true);
  assert.equal(launched[0].serviceWorkers, "block");
  assert.equal(rows[0].id, "item-10");
  assert.equal(rows[0].sourcePrice, "599.00");
  assert.equal(rows[0].publicationRestricted, true);
  assert.equal(rows[0].fulfillmentReady, false);
  for (const key of ["mrpEvidence", "stock", "availability", "mrp", "regularPrice", "offerProof"])
    assert.equal(key in rows[0], false);
  const invalid = [
    documentFor(product, origin + "/other"),
    documentFor([product, product]),
    documentFor({ ...product, productID: undefined, sku: undefined }),
    documentFor({ ...product, offers: [product.offers, product.offers] }),
    documentFor({ ...product, offers: { ...product.offers, requiresCoupon: true } }),
    documentFor({ ...product, offers: { ...product.offers, priceValidUntil: "2000-01-01" } }),
    documentFor(product, url, '<script>location.href="/blocked"</script>'),
  ];
  for (const html of invalid) assert.deepEqual(await inspect(html, url, source, structured), []);
  assert.equal(launched.length, invalid.length + 1);
  assert.ok(observed.every(observation => observation === url));
});
