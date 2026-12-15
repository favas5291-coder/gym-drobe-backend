"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { shopify, liveProduct } = require("../utils/partner/adapters");
const { enrich } = require("../utils/partner/media");
const { resolve, stats } = require("../utils/partner/mrp");
const { extract } = require("../utils/partner/pageMrp");
const { normalized } = require("../utils/partner/product");
const source = {
  platform: "shopify",
  origin: "https://catalogue-mrp.example",
  currency: "INR",
  repairEnabled: true,
  mrpRequired: true,
  priceMode: "smart99",
  dispatchConfirmed: true,
};
const hoodie = {
  id: 1,
  handle: "hoodie",
  vendor: "Training",
  product_type: "Hoodies",
  title: "Training Hoodie",
  target_gender: "Women",
  collections: ["New", { title: "Women" }, { invalid: 1 }],
  published_at: "2026-09-02T00:00:00Z",
  images: [{ src: source.origin + "/hoodie.webp" }],
  options: [{ name: "Colour" }, { name: "Size" }],
  variants: [
    {
      id: 21,
      sku: "BLUE-S",
      option1: "Blue",
      option2: "S",
      price: "1699.00",
      compare_at_price: "2199",
      available: true,
      inventory_quantity: 5,
    },
    {
      id: 22,
      sku: "BLUE-M",
      option1: "Blue",
      option2: "M",
      price: "1799.00",
      compare_at_price: "2399",
      available: true,
      inventory_quantity: 3,
    },
  ],
};
const row = () => shopify(hoodie, source);
function product(i = 0) {
  const v = hoodie.variants[i];
  const url = row().url + "?variant=" + v.id;
  return {
    "@type": "Product",
    sku: v.sku,
    size: v.option2,
    color: v.option1,
    url,
    offers: { "@type": "Offer", url, priceCurrency: "INR", price: +v.price },
  };
}
const html = (...nodes) =>
  '<script type="application/ld+json">' +
  JSON.stringify({
    "@graph": [
      {
        "@type": "ProductGroup",
        productGroupID: "1",
        url: row().url,
        hasVariant: nodes,
      },
    ],
  }) +
  "</script>";
const evidence = html(
  { ...product(), description: "Maximum retail price: ₹2199" },
  { ...product(1), additionalProperty: [{ name: "MRP", value: 2399 }] },
);
test("a permitted official page can supply two independently identified ceilings", () => {
  const raw = row();
  assert.equal(raw.gender, "Women");
  assert.deepEqual(raw.collections, ["New", "Women"]);
  assert.deepEqual(raw.optionNames, ["colour", "size"]);
  assert.equal(raw.launchedAt, hoodie.published_at);
  assert.equal(stats(raw, source).verified, false);
  raw.pageMrp = extract(evidence, raw);
  assert.equal(stats(raw, source).verified, true);
  assert.deepEqual(
    normalized(raw, source).fields.variantPrices.map((v) => [
      v.mrpUnitAmount,
      v.customerUnitAmount,
    ]),
    [
      [219900, 179900],
      [239900, 189900],
    ],
  );
  assert.equal(
    resolve(raw, source).variants[0].mrpMethod,
    "Official variant page",
  );
  assert.equal(
    resolve(raw, source, raw.pageMrp.expires).variants[0].mrp,
    undefined,
  );
  raw.variants[0].sku = "different";
  assert.equal(stats(raw, source).verified, false);
});
test("reordering the same variants retains exact unexpired page evidence without another request", async () => {
  const { enrichPrices, fingerprint } = require("../utils/partner/pageMrp");
  const raw = row();
  const stamp = extract(evidence, raw);
  raw.variants.reverse();
  raw.variants[0].availability = false;
  const cache = new Map([["1", { pageMrp: stamp }]]);
  let reads = 0;
  await enrichPrices({ ...source, syncPrice: true }, [raw], async () => { reads++; }, cache);
  assert.equal(reads, 0);
  assert.equal(raw.pageMrp.expires, stamp.expires);
  assert.deepEqual(resolve(raw, source).variants.map(v => [v.id, v.mrp]), [[22, 2399], [21, 2199]]);
  assert.equal(resolve(raw, source, stamp.expires).variants[0].mrp, undefined);
  raw.pageMrp = { ...stamp, key: fingerprint(raw, true) };
  assert.equal(stats(raw, source).verified, true);
  for (const patch of [{ sourcePrice: 1798 }, { id: 23 }, { sku: "BLUE-L" }, { size: "L" }, { color: "Grey" }]) {
    const changed = { ...raw, variants: [{ ...raw.variants[0], ...patch }, raw.variants[1]] };
    assert.equal(stats(changed, source).missing, 2);
  }
});
test("manufacturer declarations match Shopify product GIDs without accepting variant or unrelated IDs", () => {
  const read = id => extract(evidence.replace('"productGroupID":"1"', '"productGroupID":"' + id + '"'), row());
  assert.deepEqual(read("gid://shopify/Product/1").values, [["21", 2199], ["22", 2399]]);
  for (const id of ["gid://shopify/ProductVariant/1", "gid://shopify/Product/2", "gid://other/Product/1"])
    assert.deepEqual(read(id).values, []);
});
test("a single variant offer on a canonical parent page requires its own evidence", () => {
  const p = product();
  const offer = { ...p.offers, sku: p.sku, mrp: 2199 };
  const read = (change, parent) => extract('<script type="application/ld+json">' + JSON.stringify({
    "@type": "Product", url: row().url, sku: p.sku, mrp: 9999, ...parent, offers: { ...offer, ...change },
  }) + "</script>", row());
  const fresh = read();
  assert.deepEqual(fresh.matches, ["21"]);
  assert.deepEqual(fresh.values, [["21", 2199]]);
  const raw = row();
  raw.pageMrp = fresh;
  assert.equal(stats(raw, source).missing, 1);
  assert.deepEqual(read({ mrp: undefined, compare_at_price: 2199 }).values, []);
  assert.deepEqual(read({ price: 1599 }).conflicts, ["21"]);
  for (const change of [
    { sku: undefined }, { sku: "BLUE-M" }, { color: "Black" }, { size: "L" },
    { url: row().url }, { url: product(1).url }, { priceCurrency: "USD" },
    { requiresCoupon: true }, { priceValidUntil: "2000-01-01" },
  ]) assert.deepEqual(read(change).matches, []);
  for (const parent of [{ membersOnly: true }, { sku: "BLUE-M" }, { url: "https://other.example" }])
    assert.deepEqual(read({}, parent).matches, []);
});
test("wrong variant, price, product, expiry and comparison data never relax a hold", () => {
  const p = product();
  for (const node of [
    { ...p, sku: "NO-MATCH", mrp: 2199 },
    { ...p, size: "M", mrp: 2199 },
    { ...p, url: "https://other.example/sample", mrp: 2199 },
    { ...p, url: product(1).url, mrp: 2199 },
    { ...p, offers: { ...p.offers, priceCurrency: "USD", mrp: 2199 } },
    { ...p, offers: { ...p.offers, price: 1399, mrp: 2199 } },
    { ...p, offers: { ...p.offers, priceValidUntil: "2020-01-01", mrp: 2199 } },
    {
      ...p,
      offers: {
        ...p.offers,
        priceSpecification: { priceType: "ListPrice", price: 2199 },
      },
    },
    {
      ...p,
      compare_at_price: "2199",
      regular_price: 2199,
      description: "<s>₹2199</s>",
    },
  ])
    assert.deepEqual(extract(html(node), row()).values, []);
  assert.throws(
    () => extract(html({ ...p, mrp: 2099 }, { ...p, mrp: 2199 }), row()),
    /Conflicting/,
  );
  const raw = row();
  raw.pageMrp = extract(html({ ...p, mrp: 1700 }), raw);
  assert.equal(stats(raw, source).missing, 1);
  assert.throws(() => normalized(raw, source), /exceeds/);
});
test("cold scan, persisted negative/positive cache, and live checkout only for page evidence", async () => {
  const saved = new Map();
  let pageReads = 0,
    response = html(product());
  const Listing = {
    find: () => ({
      select: () => ({
        lean: async () =>
          Array.from(saved, ([externalId, source]) => ({ externalId, source })),
      }),
    }),
  };
  const reader = async (s, url, types, opts) => {
    if (url.endsWith(".json"))
      return { buffer: Buffer.from(JSON.stringify({ product: hoodie })) };
    assert.equal(opts.anonymous, true);
    if (url.endsWith("robots.txt"))
      return { buffer: Buffer.from("User-agent: *\nAllow: /\n") };
    if (url.endsWith(".js")) return { buffer: Buffer.from("{}") };
    assert.equal(url, row().url);
    pageReads++;
    return { url, buffer: Buffer.from(response) };
  };
  async function scan() {
    const item = row();
    await enrich(source, [item], reader, Listing);
    saved.set("1", item);
    return item;
  }
  await scan();
  await scan();
  assert.equal(pageReads, 1);
  saved.clear();
  response = evidence;
  await scan();
  const cached = await scan();
  assert.equal(pageReads, 2);
  assert.equal(stats(cached, source).verified, true);
  response = html(product());
  const live = await liveProduct(source, { source: cached }, reader);
  assert.equal(pageReads, 3);
  assert.equal(stats(live, source).verified, false);
  await liveProduct(source, { source: row() }, reader);
  assert.equal(pageReads, 3);
});
test("robots exclusions, repeated SKU and existing manufacturer labels avoid page reads", async () => {
  const s = { ...source, origin: "https://robots-mrp.example" };
  let reads = 0;
  const reader = async (_, url) => {
    reads++;
    assert.ok(url.endsWith("robots.txt"));
    return { buffer: Buffer.from("User-agent: *\nDisallow: /products/") };
  };
  const Listing = {
    find: () => ({ select: () => ({ lean: async () => [] }) }),
  };
  const duplicate = shopify(hoodie, s);
  duplicate.variants[0].sku = duplicate.variants[1].sku;
  await enrich(s, [duplicate], reader, Listing);
  assert.equal(reads, 0);
  const raw = shopify(hoodie, s);
  await enrich(s, [raw], reader, Listing);
  assert.equal(reads, 1);
  assert.equal(stats(raw, s).verified, false);
  assert.ok(raw.pageMrp.retryAfter > Date.now());
  const cap = shopify(
    {
      ...hoodie,
      body_html: "<li>MRP: Rs.999/- incl. of all taxes.</li>",
      variants: [{ ...hoodie.variants[0], price: 349 }],
    },
    s,
  );
  assert.equal(stats(cap, s).verified, true);
  await enrich(s, [cap], reader, Listing);
  assert.equal(cap.pageMrp, undefined);
  assert.equal(reads, 1);
});
test("inactive markup, incomplete option identity and a source throttle fail closed", async () => {
  const raw = row();
  assert.deepEqual(extract("<!-- " + evidence + " -->", raw).values, []);
  assert.deepEqual(
    extract("<template>" + evidence + "</template>", raw).values,
    [],
  );
  const s = { ...source, origin: "https://throttled-mrp.example" };
  const missing = shopify(hoodie, s);
  const Listing = {
    find: () => ({ select: () => ({ lean: async () => [] }) }),
  };
  await assert.rejects(
    enrich(
      s,
      [missing],
      async (_, url) => {
        if (url.endsWith("robots.txt"))
          return { buffer: Buffer.from("User-agent: *\nAllow: /") };
        throw Object.assign(Error("Temporarily throttled"), {
          retryAfterMs: 110000,
        });
      },
      Listing,
    ),
    (error) => error.retryAfterMs === 110000,
  );
  assert.equal(missing.pageMrp, undefined);
});
test("exact variant page prices corroborate retail independently of MRP and conflicts win", () => {
  const p = product(), mismatch = {...p, offers:{...p.offers,price:199}};
  for (const pair of [[p,mismatch],[mismatch,p]]) {
    const stamp = extract(html(...pair,product(1)),row());
    assert.deepEqual(stamp.matches,["22"]);
    assert.deepEqual(stamp.conflicts,["21"]);
    assert.deepEqual(stamp.values,[]);
  }
  const stamp = extract(html({...mismatch,offers:{...mismatch.offers,validForMemberTier:"Gold"}},p),row());
  assert.deepEqual(stamp.matches,["21"]);
  assert.deepEqual(stamp.conflicts,[]);
  assert.deepEqual(stamp.values,[]);
});
test("Shopify JavaScript containing a template pattern cannot hide the real variant schema", () => {
  const raw = row();
  const page = '<script>const pattern = /<template[ >]/gi;</script>' + evidence +
    '<template>' + html({...product(),mrp:200}) + '</template>';
  const result = extract(page,raw);
  assert.deepEqual(result.matches,["21","22"]);
  assert.deepEqual(result.values,[["21",2199],["22",2399]]);
});
test("EMI, down payments and conditional coupons cannot become a retail quote", () => {
  for (const priceType of ["EMI","down_payment","installment","coupon-only"]) {
    const p = product();
    const offer = {...p.offers, price:1, priceType};
    assert.deepEqual(extract(html({...p,offers:offer}),row()).conflicts,[]);
    const raw = row();
    raw.variants[0].priceType = priceType;
    assert.throws(()=>normalized(raw,source),/unconditional/);
  }
});
test("display commitment requires current exact matches and never authorizes checkout", () => {
  const { syncPreview, customerView } = require("../utils/partner/storeVisibility");
  const origin = "https://second-brand.example";
  const c = {...source,origin,supplier:"s",syncPrice:true,syncStock:true,autoPublish:true,
    releaseWhenReady:true,autoOffers:true,interval:5,
    cataloguePermission:{origin,supplier:"s",approvedAt:new Date(),showPending:true}};
  const raw = shopify({...hoodie,images:[{src:origin+"/hoodie.jpg"}]},c);
  raw.pageMrp=extract(html(product(),product(1)).replaceAll(source.origin,origin),raw);
  const productDoc={catalogueOnly:true};
  const input={raw,source:c,product:productDoc,allowEstimate:true,display:true,job:{},row:{},
    reason:"A verified MRP is missing.",...normalized(raw,c)};
  function read(){
    syncPreview(input);
    return customerView(productDoc);
  }
  const card=read();
  assert.equal(card.price,null);
  assert.equal(card.purchasable,false);
  assert.equal(card.stock,0);
  assert.deepEqual(card.previewStatus.options.map(o=>o.retailPaise),[179900,189900]);
  assert.equal(card.previewStatus.options[0].referencePaise,219900);
  assert.doesNotMatch(JSON.stringify(card),/sourcePrice|estimate|mrp|supplier|markup/i);
  productDoc.previewStatus.retailUntil=Date.now()-100;
  assert.equal(customerView(productDoc).previewStatus.options[0].retailPaise,undefined);
  for(const denied of [{reason:"Official variant prices disagree."},{row:{publicationHold:true}},
    {source:{...c,supplier:"other"}},{source:{...c,cataloguePermission:null}},
    {source:{...c,syncPrice:false}},{source:{...c,priceMode:"percentage"}},
    {source:{...c,releaseWhenReady:false}},{job:{existingOnly:true}}]){
    syncPreview({...input,...denied});
    assert.equal(customerView(productDoc).previewStatus.options[0]?.retailPaise,undefined);
  }
  raw.variants[1].sourcePrice="999";
  assert.equal(read().previewStatus.options[0].retailPaise,undefined);
  raw.variants[1].sourcePrice="1799";
  raw.pageMrp.matches.pop();
  assert.equal(read().previewStatus.options[0].retailPaise,undefined);
});

test("typed JSON-LD with same-origin relative links requires the exact SKU, option, price and variant", () => {
  const variant = product();
  const url = "/products/hoodie?variant=21";
  const p = { ...variant, "@type": ["https://schema.org/Product"], url, mrp: 2199,
    offers: { ...variant.offers, "@type": "https://schema.org/Offer", url } };
  const read = (overrides) => extract(html({ ...p, ...overrides }), row()).values;
  assert.deepEqual(read({}), [["21", 2199]]);
  for (const changed of [
    { sku: "BLUE-L" }, { url: "/products/another?variant=21" }, { size: "M" },
    { offers: { ...p.offers, url: "https://other.example" + url } },
    { offers: { ...p.offers, url: "?variant=22" } },
    { offers: { ...p.offers, price: 1499 } },
    { offers: { ...p.offers, "@type": "AggregateOffer" } },
    { offers: { ...p.offers, validForMemberTier: "Gold" } },
  ]) assert.deepEqual(read(changed), []);
});

test("refresh expiring retail evidence first and isolate a missing product page", async () => {
  const { enrichPrices, fingerprint } = require("../utils/partner/pageMrp");
  const s = { ...source, syncPrice: true, origin: "https://refresh-mrp.example" };
  const rows = [1, 2, 3].map(id => shopify({ ...hoodie, id, handle: "item-" + id }, s));
  const now = Date.now();
  const cache = new Map(rows.slice(1).map(r => [String(r.id), { pageMrp: {
    version: 2, checkedAt: now - 86000000, expires: now + (4 - r.id) * 10000,
    values: [], matches: ["21", "22"], key: fingerprint(r),
  }}]));
  const probes = [];
  await enrichPrices(s, rows, async (_, url) => {
    if (url.endsWith("robots.txt")) return {buffer: Buffer.from("User-agent: *\nAllow: /")};
    probes.push(new URL(url).pathname);
    if (url.endsWith("item-3")) throw Object.assign(Error("missing"), { httpStatus: 404 });
    return { buffer: Buffer.from("<html></html>") };
  }, cache);
  assert.deepEqual(probes, ["/products/item-3", "/products/item-2", "/products/item-1"]);
  assert.equal(rows[2].pageMrp.expires, now + 10000);
  assert.ok(rows[2].pageMrp.retryAfter > now);
  assert.deepEqual(rows[1].pageMrp.matches, []);
});

test("a failed retrieval is distinct from a negative check and a changed disclosure wakes a cached result", async () => {
  const { enrichPrices } = require("../utils/partner/pageMrp");
  const s = { ...source, syncPrice: true, origin: "https://changed-disclosure.example" };
  const sample = description => shopify({ ...hoodie, body_html: description }, s);
  let hits = 0;
  const read = async (_, url) => {
    if (url.endsWith("robots.txt")) return { buffer: Buffer.from("User-agent: *\nAllow: /") };
    hits++;
    if (hits === 1) throw Object.assign(Error("Unavailable"), { httpStatus: 503 });
    return { buffer: Buffer.from(hits === 2 ? "<html/>" : evidence.replaceAll(source.origin, s.origin)) };
  };
  const prior = new Map();
  async function scan(copy) {
    const next = sample(copy);
    await enrichPrices(s, [next], read, prior);
    prior.set("1", next);
    return next.pageMrp;
  }
  const failed = await scan("A");
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.checkedAt, undefined);
  assert.ok(failed.retryAfter > failed.attemptedAt);
  await scan("A");
  assert.equal(hits, 1);
  // Simulate expiry of the backoff without touching the worker clock.
  failed.retryAfter = 0;
  const missing = await scan("A");
  assert.equal(missing.outcome, "missing");
  assert.ok(missing.checkedAt);
  await scan("A");
  assert.equal(hits, 2);
  const verified = await scan("B");
  assert.equal(verified.outcome, "evidence");
  assert.equal(verified.values.length, 2);
  assert.equal(hits, 3);
});

test("malformed exact disclosures revoke old evidence and a failed retry cannot clear the conflict", async () => {
  const { enrichPrices, readCache } = require("../utils/partner/pageMrp");
  const s = { ...source, syncPrice: true, origin: "https://invalid-mrp.example" };
  const sample = description => shopify({ ...hoodie, body_html: description }, s);
  const prior = new Map();
  let response = evidence;
  const read = async (_, url) => {
    if (url.endsWith("robots.txt")) return { buffer: Buffer.from("User-agent: *\nAllow: /") };
    if (!response) throw Object.assign(Error("Unavailable"), { httpStatus: 503 });
    return { buffer: Buffer.from(response.replaceAll(source.origin, s.origin)) };
  };
  async function scan(copy) {
    const next = sample(copy);
    await enrichPrices(s, [next], read, prior);
    prior.set("1", next);
    return next;
  }
  const valid = await scan("A");
  assert.equal(readCache(valid, s).size, 2);
  valid.pageMrp.checkedAt -= 80000000;
  valid.pageMrp.expires -= 80000000;
  response = html({ ...product(), mrp: "invalid" }, { ...product(1), mrp: 2399 });
  const invalid = await scan("A");
  assert.equal(invalid.pageMrp.outcome, "conflict");
  assert.deepEqual(invalid.pageMrp.conflicts, ["21"]);
  assert.deepEqual([...readCache(invalid, s)], [["22", 2399]]);
  response = null;
  for (const copy of ["B", "C"]) {
    const failure = await scan(copy);
    assert.equal(failure.pageMrp.outcome, "failed");
    assert.deepEqual(failure.pageMrp.conflicts, ["21"]);
    assert.equal(readCache(failure, s), undefined);
  }
  response = evidence;
  prior.get("1").pageMrp.retryAfter = 0;
  assert.deepEqual((await scan("C")).pageMrp.conflicts, []);
});
