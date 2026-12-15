"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { extract, enrichPrices, readCache } = require("../utils/partner/pageMrp");
const { enrich } = require("../utils/partner/media");
const source = {
  platform: "shopify", currency: "INR", origin: "https://recover-price.example",
  repairEnabled: true, syncPrice: true, mrpRequired: true,
};
function row(id) {
  const path = "/products/shirt-" + id;
  return {
    id, currency: "INR", inventoryUrl: path + ".json", url: source.origin + path,
    variants: [{ id: 100 + id, sku: "S-" + id, size: "S", color: "Blue", sourcePrice: 599 }],
  };
}
const read = calls => async (_, url) => {
  if (url.endsWith("robots.txt")) return { buffer: Buffer.from("User-agent: *\nAllow: /") };
  calls.push(url);
  return { url, buffer: Buffer.from("<html></html>") };
};
test("legacy page cache without an outcome is revisited independently of gallery readiness", async () => {
  const first = row(1);
  const legacy = extract("", first);
  delete legacy.outcome;
  legacy.matches = ["101"];
  const Listing = { find: () => ({ select: () => ({ lean: async () => [
    { externalId: "1", source: { pageMrp: legacy } },
  ] }) }) };
  const calls = [];
  await enrich(source, [first], read(calls), Listing);
  assert.deepEqual(calls, [first.url]);
  assert.equal(first.pageMrp.outcome, "missing");
  assert.equal(readCache(first, source), undefined);
});
test("private rescans rotate, but prepared results cannot replace a live check", async () => {
  const prepared = row(2);
  prepared.pageMrp = extract("", prepared);
  const Listing = { find: () => ({ select: () => ({ lean: async () => [
    { externalId: "2", prepared: { raw: prepared } },
  ] }) }) };
  const calls = [];
  await enrich(source, [row(2), row(3)], read(calls), Listing, { prepare: true });
  assert.deepEqual(calls, [row(3).url]);
  await enrich(source, [row(2)], read(calls), Listing);
  assert.deepEqual(calls, [row(3).url, row(2).url]);
});
test("activation uses a newer preview finding only as a hint to revisit the approved official page", async () => {
  const approved = row(2), waiting = row(3), blocked = row(4);
  const entries = [approved, waiting, blocked].map(item => {
    const saved = extract("", item, Date.now() - 10000);
    if (item === blocked) saved.retryAfter = Date.now() + 60000;
    const draft = { ...extract("", item), outcome: item === waiting ? "missing" : "evidence",
      values: item === waiting ? [] : [[String(item.variants[0].id), 999]] };
    return { externalId: String(item.id), source: { pageMrp: saved },
      prepared: { raw: { pageMrp: draft } } };
  });
  const Listing = { find: () => ({ select: () => ({ lean: async () => entries }) }) };
  const calls = [];
  await enrich(source, [approved, waiting, blocked, row(5)], read(calls), Listing, { activate: true });
  assert.deepEqual(calls, [approved.url]);
  assert.equal(approved.pageMrp.outcome, "missing");
  assert.deepEqual(approved.pageMrp.values, []);
  assert.equal(readCache(approved, source), undefined);
});
test("limited probes reserve room for new products and respect the retry window on price changes", async () => {
  const rows = [1, 2, 3, 4, 5].map(row);
  const cache = new Map(rows.slice(0, 3).map(item => {
    const pageMrp = extract("", item, Date.now() - 80000000);
    pageMrp.matches = [String(item.variants[0].id)];
    return [String(item.id), { pageMrp }];
  }));
  const failed = extract("", rows[3]);
  failed.outcome = "failed";
  failed.retryAfter = Date.now() + 3600000;
  cache.set("4", { pageMrp: failed });
  rows[3].variants[0].sourcePrice++;
  const calls = [];
  await enrichPrices({ ...source, interval: 60 }, rows, read(calls), cache);
  assert.ok(calls.includes(rows[4].url));
  assert.ok(!calls.includes(rows[3].url));
  assert.ok(calls.length <= 3);
  assert.equal(rows[3].pageMrp.retryAfter, failed.retryAfter);
  assert.equal(readCache(rows[3], source), undefined);
});
test("only labelled MRP on an exact, matching offer counts and contradictory evidence blocks", () => {
  const item = row(6);
  const url = item.url + "?variant=106";
  const variant = {
    "@type": "Product", sku: "S-6", url, color: "Blue", size: "S",
    offers: { "@type": "Offer", priceCurrency: "INR", price: 599, url },
  };
  function parse() {
    const group = { "@type": "ProductGroup", productGroupID: "6", url: item.url, hasVariant: [variant] };
    return extract('<script type="application/ld+json">' + JSON.stringify({ "@graph": [group] }) + "</script>", item, Date.now(), true);
  }
  variant.offers.description = "List price: ₹999";
  assert.deepEqual(parse().values, []);
  variant.offers.description = "MRP: ₹999";
  assert.deepEqual(parse().values, [["106", 999]]);
  variant.description = "MRP: ₹899";
  assert.deepEqual(parse().conflicts, ["106"]);
});

test("limited manufacturer reads favor a stock-positive option with a new lead and do not apply the hint itself", async () => {
  const items = [7, 8, 9].map(row);
  items[0].variants[0].availability = false;
  items[1].variants[0].availability = true;
  items[2].variants[0].availability = true;
  const requests = [];
  const limited = { ...source, syncPrice: false, origin: "https://priority.gymdrobe.example" };
  for (const item of items) item.url = limited.origin + item.inventoryUrl.slice(0,-5);
  await enrichPrices(limited, items, read(requests), new Map([["9", { recheck: true }]]));
  assert.deepEqual(requests, [items[2].url]);
  assert.equal(items[2].pageMrp.outcome, "missing");
  assert.equal(readCache(items[2], limited), undefined);
});
