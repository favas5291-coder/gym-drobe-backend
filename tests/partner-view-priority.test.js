"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPriorities } = require("../utils/partner/viewPriority");
const product = { _id: "123456789012345678901234", catalogueOnly: true, previewStatus: { expires: 10 } };
const source = { _id: "brand", supplier: "brand", platform: "shopify", syncStock: true,
  origin: "https://example.com",
  cataloguePermission: { supplier: "brand", approvedAt: new Date(), origin: "https://example.com", showPending: true } };
const job = { mode: "sync" };
const state = { maps: [], pages: ["ordinary", "other", "end"], rechecks: ["linked"], checked: 2 };
function cursor() { return { discoveryMethod: "sitemap", next: JSON.stringify(state) }; }

test("a stale preview advances an existing URL once while retaining the ordinary first slot and every recheck", async () => {
  const hints = createPriorities();
  hints.note(product, 12);
  hints.note(product, 13);
  const data = cursor();
  const Listing = { find(q) {
    assert.equal(q.connection, "brand");
    assert.deepEqual(q.product.$in, [product._id]);
    assert.equal(q.publicationState, "blocked");
    return this;
  }, select() { return this; }, limit(){ return this; }, maxTimeMS(){ return this; },
    lean: async () => [{ product: product._id, canonical: "end" }] };
  await hints.prioritize(source, job, data, Listing, 14);
  assert.deepEqual(JSON.parse(data.next), { ...state, pages: ["ordinary", "end", "other"] });
  const second = cursor();
  await hints.prioritize(source, job, second, Listing, 15);
  assert.deepEqual(second, cursor());
});

test("fresh and expired hints, inactive approvals, unrelated URLs and failed lookups cannot extend the crawl", async () => {
  const hints = createPriorities();
  let called = 0;
  const data = cursor();
  const Listing = { find(){ called++; return this; }, select(){ return this; },
    limit(){ return this; }, maxTimeMS(){ return this; },
    lean: async () => [{ product: product._id, canonical: "not-in-map" }] };
  hints.note(product, 1);
  hints.note({ ...product, catalogueOnly: false }, 20);
  await hints.prioritize(source, job, data, Listing, 20);
  hints.note(product, 21);
  await hints.prioritize({ ...source, awaitingPublication: true }, job, data, Listing, 22);
  await hints.prioritize(source, { mode: "publish" }, data, Listing, 22);
  assert.equal(called, 0);
  await hints.prioritize(source, job, data, Listing, 23);
  await hints.prioritize(source, job, data, { find(){ throw Error("timeout"); } }, 24);
  await hints.prioritize(source, job, data, Listing, 1000000);
  assert.equal(called, 1);
  assert.deepEqual(data, cursor());
});
