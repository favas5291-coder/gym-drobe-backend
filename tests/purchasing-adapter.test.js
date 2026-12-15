"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const dns = require("node:dns").promises;
const https = require("node:https");
const { adapter, liveEnabled } = require("../utils/purchasing/adapter");

const connection = {
  _id: "brand1",
  origin: "https://catalogue.example",
  supplier: "supplier1",
};
const account = "account-1";
const config = {
  account,
  supplier: connection.supplier,
  origin: connection.origin,
  endpoint: "https://orders.example/integration/v1",
  token: "fake-only-not-a-real-token",
};
const configure = (overrides) => {
  process.env.GYMDROBE_PURCHASE_ADAPTERS = JSON.stringify({
    brand1: { ...config, ...overrides },
  });
};
test.beforeEach(() => {
  delete process.env.GYMDROBE_LIVE_PURCHASING;
  delete process.env.GYMDROBE_PURCHASE_ADAPTERS;
});

function transport(t, reply) {
  const calls = [];
  t.mock.method(dns, "lookup", async () => [{ address: "8.8.8.8", family: 4 }]);
  t.mock.method(https, "request", (url, opts, emit) => {
    const req = new EventEmitter();
    req.end = (body) => {
      calls.push({ url, opts, body });
      const { status = 200, data = {}, raw } = reply(url);
      const stream = Readable.from([Buffer.from(raw ?? JSON.stringify(data))]);
      stream.statusCode = status;
      stream.headers = { "content-type": "application/json" };
      emit(stream);
    };
    return req;
  });
  return calls;
}

test("trusted adapter requires bound supplier, account and catalogue, and defaults to off", async (t) => {
  const calls = transport(t, () => ({}));
  assert.equal(adapter(connection), null);
  assert.equal(liveEnabled(), false);
  for (const changes of [
    { supplier: "other" },
    { origin: "https://other.example" },
    { account: null },
    { token: "" },
    { endpoint: "https://127.0.0.1" },
    { endpoint: "http://orders.example" },
    { endpoint: "https://orders.example?a=1" },
    { endpoint: "https://orders.example/%2f" },
  ]) {
    configure(changes);
    assert.equal(adapter(connection), null);
  }
  configure();
  const source = adapter(connection);
  assert.ok(source.key);
  configure({ token: "rotated-fake-token" });
  assert.equal(adapter(connection).key, source.key);
  configure({ account: "different-account" });
  assert.notEqual(adapter(connection).key, source.key);
  await assert.rejects(source.submit({ reference: "r1" }));
  await assert.rejects(source.quote({ reference: "r1" }));
  await assert.rejects(source.lookup("../orders"));
  assert.equal(calls.length, 0);
});

test("read-only test requires all capabilities for this business account and fresh nonce", async (t) => {
  configure();
  const source = adapter(connection);
  let overrides = {};
  const calls = transport(t, (url) => ({
    data: {
      nonce: url.searchParams.get("nonce"),
      account,
      catalogueOrigin: connection.origin,
      currency: "INR",
      authorizedBusinessOrders: true,
      directShipping: true,
      idempotency: true,
      signedQuotes: true,
      exactVariants: true,
      lookupByReference: true,
      collectOnDelivery: false,
      ...overrides,
    },
  }));
  assert.equal(await source.test(), true);
  for (overrides of [
    { account: "different" },
    { currency: "EUR" },
    { exactVariants: false },
    { signedQuotes: false },
    { collectOnDelivery: true },
    { nonce: "old" },
    { idempotency: false },
    { lookupByReference: null },
  ])
    assert.equal(await source.test(), false);
  assert.ok(calls.every((x) => x.opts.method === "GET"));
});

test("submit uses one pinned TLS POST, exact reference and independent read-only lookup", async (t) => {
  configure();
  const calls = transport(t, () => ({ status: 201, data: { received: true } }));
  process.env.GYMDROBE_LIVE_PURCHASING = "yes";
  const source = adapter(connection);
  const payload = { reference: "purchase_341", quoteId: "signed-by-supplier" };
  await source.quote(payload);
  assert.deepEqual(await source.submit(payload), { received: true });
  delete process.env.GYMDROBE_LIVE_PURCHASING;
  await source.lookup(payload.reference);
  assert.deepEqual(
    calls.map((c) => c.url.pathname),
    [
      "/integration/v1/quotes",
      "/integration/v1/orders",
      "/integration/v1/orders/purchase_341",
    ],
  );
  const { opts, body } = calls[1];
  assert.equal(opts.headers["Idempotency-Key"], payload.reference);
  assert.equal(opts.headers["X-Partner-Account"], account);
  assert.equal(opts.rejectUnauthorized, true);
  assert.equal(opts.method, "POST");
  assert.deepEqual(JSON.parse(body), payload);
  opts.lookup("orders.example", {}, (err, address) =>
    assert.equal(address, "8.8.8.8"),
  );
  assert.equal(calls[2].opts.method, "GET");
});

test("mixed private DNS, redirects, invalid or oversized responses never retry or expose raw messages", async (t) => {
  configure();
  const source = adapter(connection);
  let reply = {};
  const calls = transport(t, () => reply);
  dns.lookup.mock.mockImplementationOnce(async () => [
    { address: "8.8.8.8" },
    { address: "192.168.0.1" },
  ]);
  await assert.rejects(source.test());
  assert.equal(calls.length, 0);
  for (reply of [
    { status: 307 },
    { status: 403 },
    { raw: config.token },
    { raw: "x".repeat(66000) },
  ]) {
    await assert.rejects(source.test(), {
      message: "Supplier request could not be verified.",
    });
  }
  assert.equal(calls.length, 4);
});

test("emergency stop after DNS verification prevents a submission", async (t) => {
  configure();
  const calls = transport(t, () => ({}));
  process.env.GYMDROBE_LIVE_PURCHASING = "yes";
  const source = adapter(connection);
  const payload = { reference: "order-1" };
  const beforeSend = t.mock.fn(async () => false);
  await assert.rejects(source.submit(payload, beforeSend));
  assert.equal(beforeSend.mock.callCount(), 1);
  assert.equal(dns.lookup.mock.callCount(), 1);
  assert.equal(calls.length, 0);
  await source.submit(payload, async () => true);
  assert.equal(calls.length, 1);
});

test("opt-in tracking polls only the bound HTTPS account using opaque GET references", async (t) => {
  const calls = transport(t, () => ({ data: { status: "pending" } }));
  configure();
  const original = adapter(connection);
  assert.equal(original.tracking, undefined);
  configure({ pollTracking: "true" });
  assert.equal(adapter(connection).tracking, undefined);
  configure({ pollTracking: true });
  const enabled = adapter(connection);
  assert.equal(enabled.key, original.key);
  await assert.rejects(enabled.tracking("../bad"));
  assert.deepEqual(await enabled.tracking("gd_1"), { status: "pending" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/integration/v1/orders/gd_1/tracking");
  assert.equal(calls[0].opts.method, "GET");
  assert.equal(calls[0].opts.headers["X-Partner-Account"], account);
  assert.equal(calls[0].body, null);
});
