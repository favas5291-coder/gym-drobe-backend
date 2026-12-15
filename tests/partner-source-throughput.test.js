"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const { EventEmitter } = require("node:events");
const { sitemap } = require("../utils/partner/discovery");
const { read } = require("../utils/partner/access");
const { readPublic } = require("../utils/productSource");

const shop = origin => ({ origin, platform: "shopify", currency: "INR", repairEnabled: true });

function batch(t, source, count, crawlDelay = 0) {
  t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
  const log = [];
  const res = (url, body) => ({ buffer: Buffer.from(body), url });
  const read = async (_, url, __, options) => {
    const { pathname } = new URL(url);
    log.push([pathname, options.etag]);
    t.mock.timers.tick(Math.max(1, crawlDelay) * 1000);
    if (pathname === "/robots.txt") return res(url, "User-agent: *\nAllow: /\nCrawl-delay: " + crawlDelay);
    if (pathname === "/sitemap.xml") {
      if (options.etag) return { url, notModified: true, etag: options.etag };
      const xml = "<urlset>" + Array.from({ length: count }, (_, i) =>
        "<url><loc>/products/top" + i + "</loc></url>").join("") + "</urlset>";
      return { ...res(url, xml), etag: '"map1"' };
    }
    const handle = pathname.split("/")[2].split(".")[0];
    const id = Number(handle.slice(3)) + 1;
    const variant = {
      id: 100 + id, product_id: id, sku: "SKU-" + id, option1: "S",
      price: "599.00", price_currency: "INR",
    };
    const product = {
      id, handle, title: "Shirt", vendor: "Example", product_type: "T-Shirts",
      options: [{ name: "Size" }], images: [{ src: source.origin + "/photo.jpg" }],
      variants: [variant],
    };
    if (url.endsWith(".json")) return res(url, JSON.stringify({ product }));
    assert.ok(url.endsWith(".js"));
    return res(url, JSON.stringify({
      ...product, variants: [{ ...variant, price: 59900, available: read.stock }],
    }));
  };
  read.stock = true;
  return { log, read };
}

test("bounded sitemap chunks checkpoint exact products and revalidate the index without caching stock", async t => {
  const source = shop("https://fast-sitemap.example");
  const { log, read } = batch(t, source, 12);
  const first = await sitemap(source, null, read);
  const second = await sitemap(source, first.next, read);
  const third = await sitemap(source, second.next, read);
  assert.deepEqual([first, second, third].map(r => r.rows.length), [5, 5, 2]);
  assert.equal(third.next, null);
  assert.deepEqual([...first.rows, ...second.rows, ...third.rows].map(row => row.id),
    Array.from({ length: 12 }, (_, i) => i + 1));
  assert.equal(first.rows[0].variants[0].availability, true);
  read.stock = false;
  const fresh = await sitemap(source, null, read);
  assert.equal(fresh.rows[0].variants[0].availability, false);
  assert.equal(log.filter(([p]) => p === "/products/top0.js").length, 2);
  assert.deepEqual(log.filter(([p]) => p === "/sitemap.xml").map(([, tag]) => tag), [undefined, '"map1"']);
  await assert.rejects(sitemap(source, null, async () => { throw Error("timeout"); }), /timeout/);
  await assert.rejects(sitemap(source, null, async () => ({
    url: source.origin + "/other", notModified: true, etag: '"map1"',
  })), /confirm/);
  t.mock.timers.tick(7 * 3600000);
  await sitemap(source, null, read);
  assert.deepEqual(log.filter(([p]) => p === "/sitemap.xml").at(-1), ["/sitemap.xml", undefined]);
});

test("an explicit crawl delay limits the worker to a single item", async t => {
  const source = shop("https://slow-sitemap.example");
  const { read } = batch(t, source, 8, 2);
  const page = await sitemap(source, null, read);
  assert.equal(page.rows.length, 1);
  assert.equal(JSON.parse(page.next).pages.length, 7);
});

test("an origin throttle interrupts the entire chunk without following later URLs", async t => {
  const source = shop("https://limit-sitemap.example");
  const { read, log } = batch(t, source, 10);
  await assert.rejects(sitemap(source, null, async (...args) => {
    if (args[1].endsWith("top3.json")) throw Object.assign(Error("slow down"), {retryAfterMs: 60000});
    return read(...args);
  }), e => e.retryAfterMs === 60000);
  assert.equal(log.at(-1)[0], "/products/top2.js");
});

test("only anonymous partner reads pool TLS connections, and fresh DNS remains mandatory", async t => {
  const dns = require("node:dns").promises;
  const https = require("node:https");
  const source = shop("https://pool.example");
  const url = source.origin + "/products";
  const options = [];
  let ip = "8.8.8.8";
  t.mock.method(dns, "lookup", async () => [{ address: ip, family: 4 }]);
  t.mock.method(https, "request", (address, config, respond) => {
    options.push(config);
    const req = new EventEmitter();
    req.end = () => respond(Object.assign(Readable.from([Buffer.from("[]")]), {
      statusCode: 200, headers: { "content-type": "application/json", "cache-control": "private", etag: '"private"' },
    }));
    return req;
  });
  const types = ["application/json"];
  const first = await read(source, url, types, { anonymous: true });
  assert.equal(first.etag, undefined);
  await read(source, url, types, { anonymous: true });
  ip = "1.1.1.1";
  await read(source, url, types, { anonymous: true });
  const [a, b, c] = options;
  assert.ok(a.agent instanceof https.Agent && a.agent.keepAlive);
  assert.equal(a.agent, b.agent);
  const key = (req, host = "pool.example") => req.agent.getName({ ...req, host, port: 443 });
  assert.equal(key(a), key(b));
  assert.notEqual(key(a), key(c));
  assert.notEqual(key(a), key(a, "other.example"));
  a.lookup("pool.example", {}, (_, address) => assert.equal(address, "8.8.8.8"));
  await readPublic(url, false, { publicCatalogue: true, origin: source.origin, authorization: "mock", types });
  assert.equal(options.at(-1).agent, false);
  await readPublic(url, false, { types });
  assert.equal(options.at(-1).agent, false);
  ip = "127.0.0.1";
  await assert.rejects(read(source, url, types, { anonymous: true }), /Source unavailable/);
  assert.equal(options.length, 5);
});
