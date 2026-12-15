"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const express = require("express");
const { registration, registrationUpdate, bindingInput, unseal, payload, deliveryFor,
  providerResult } = require("../utils/communications/nativeDomain");
const { createProviders } = require("../utils/communications/nativeProviders");
const routes = require("../routes/nativeNotificationRoutes");

const key = crypto.randomBytes(32);
const owner = "5".repeat(24), other = "4".repeat(24);
const now = Date.now();
const input = { installationId: crypto.randomUUID(), binding: crypto.randomUUID(),
  orderUpdates: true, refresh: false, claimAt: now, platform: "ios", environment: "sandbox",
  token: "ab".repeat(32) };

test("native binding requires deliberate order consent, encrypts tokens and rejects stale access", () => {
  const parse = (changes = {}) => registration({ ...input, ...changes }, now, key);
  for (const invalid of [{ orderUpdates: false }, { claimAt: now - 360000 }, { binding: [input.binding] },
    { token: "bad" }, { platform: "android" }, { owner }]) {
    assert.throws(() => parse(invalid), { status: 400 });
  }
  const row = parse();
  assert.equal(unseal(row.tokenCipher, row._id, key), input.token);
  assert.throws(() => unseal(row.tokenCipher, "other", key));
  assert.equal(JSON.stringify(row).includes(input.token), false);
  assert.throws(() => bindingInput({device: row._id, binding: [input.binding]}), {status: 400});
  const saved = { ...row, user: owner, authVersion: 1 };
  const refresh = { ...parse({ refresh: true }), authVersion: 1 };
  assert.equal(+registrationUpdate(saved, refresh, owner).consentAt, +saved.consentAt);
  for (const previous of [{ ...saved, user: other }, { ...saved, enabled: false }, { ...saved, authVersion: 0 }]) {
    assert.throws(() => registrationUpdate(previous, refresh, owner), { status: 409 });
  }
});

test("native deliveries are scoped by device, account, consent, event and immutable order", () => {
  const order = { _id: "1".repeat(24), user: owner };
  const event = { at: now + 1, key: "fixture", kind: "confirmed" };
  const device = { ...registration(input, now, key), user: owner };
  const make = (d, e = event) => deliveryFor(order, e, d, now + 2);
  assert.equal(make(device, { ...event, at: now - 1 }), null);
  assert.equal(make({ ...device, enabled: false }), null);
  assert.equal(make({ ...device, user: other }), null);
  assert.equal(make({ ...device, expiresAt: new Date(now) }), null);
  const row = make(device);
  assert.equal(row._id, make(device)._id);
  assert.notEqual(row._id, make({ ...device, _id: "6".repeat(64) })._id);
  assert.equal(payload(row).data.url, "https://www.gymdrobe.com/orders/" + order._id);
  assert.notEqual(payload(row, "ml").body, payload(row, "hi").body);
  assert.throws(() => payload({ ...row, order: "unsafe-link" }));
  assert.equal(providerResult(404, "UNREGISTERED").invalidate, true);
  assert.equal(providerResult(429).state, "pending");
  assert.equal(providerResult(0).state, "uncertain");
});

test("native API protects devices, returns no token, and allows revocation during a pause", async t => {
  let available = true;
  const records = new Map();
  const service = {
    available: () => available,
    devices: async user => Array.from(records.values()).filter(row => row.user === user)
      .map(({ _id, binding }) => ({ _id, binding })),
    register: async (user, row) => { records.set(row._id, { ...row, user }); return row; },
    disable: async (user, value) => {
      const row = records.get(value.device);
      if (row?.user === user && row.binding === value.binding) records.delete(value.device);
    },
  };
  const app = express();
  app.use(express.json());
  app.use("/api/notifications/devices", routes({
    service, parse: body => registration(body, now, key),
    auth: (req, res, next) => {
      if (![owner, other].includes(req.headers.authorization)) return res.sendStatus(401);
      req.user = { _id: req.headers.authorization };
      next();
    },
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const call = (user, method = "GET", body) => fetch("http://127.0.0.1:" + server.address().port + "/api/notifications/devices", {
    method, headers: { Authorization: user, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await call("")).status, 401);
  assert.equal((await call(owner, "POST", { ...input, orderUpdates: false })).status, 400);
  const response = await call(owner, "POST", input);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const saved = await response.json();
  assert.equal(saved.success, true);
  assert.equal(JSON.stringify(saved).includes("token"), false);
  assert.deepEqual((await (await call(other)).json()).devices, []);
  const revoke = { device: saved.device, binding: saved.binding };
  await call(other, "DELETE", revoke);
  assert.equal(records.size, 1);
  available = false;
  assert.equal((await call(owner, "POST", input)).status, 503);
  await call(owner, "DELETE", revoke);
  assert.equal(records.size, 0);
});

test("APNs is opt-in and checks environment before simulated delivery", async () => {
  const env = { APNS_ENVIRONMENT: "sandbox", PUSH_REGISTRATION_ENABLED: "true",
    PUSH_DELIVERY_ENABLED: "true", PUSH_TOKEN_ENCRYPTION_KEY: key.toString("base64") };
  const calls = [];
  const service = createProviders({ env, connect(url) {
    const client = new EventEmitter();
    client.destroy = () => {};
    client.request = headers => {
      const stream = new EventEmitter();
      stream.close = () => {};
      stream.end = body => {
        calls.push({ url, headers, body: JSON.parse(body) });
        stream.emit("response", { ":status": 200 });
        stream.emit("end");
      };
      return stream;
    };
    return client;
  } });
  const message = payload({ order: owner, _id: "b".repeat(64) });
  assert.equal((await service.send(input, input.token, message)).state, "cancelled");
  env.GYMDROBE_NATIVE_ORDERS_ENABLED = "true";
  assert.equal(service.available(), false);
  Object.assign(env, { APNS_KEY_ID: "AAAAAAAAAA", APPLE_TEAM_ID: "BBBBBBBBBB", APNS_TOPIC: "com.gymdrobe.app",
    APNS_PRIVATE_KEY: crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey
      .export({ type: "pkcs8", format: "pem" }) });
  assert.equal(service.available("ios", "production"), false);
  assert.equal(service.available("ios", "sandbox"), true);
  assert.equal((await service.send(input, input.token, message)).state, "sent");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.url, message.data.url);
  assert.equal(calls[0].url, "https://api.sandbox.push.apple.com");
});

test("FCM validates the project and sends only to the registered device using a fake provider", async () => {
  const env = { GYMDROBE_NATIVE_ORDERS_ENABLED: "true", PUSH_REGISTRATION_ENABLED: "true",
    PUSH_DELIVERY_ENABLED: "true", PUSH_TOKEN_ENCRYPTION_KEY: key.toString("base64"), FCM_PROJECT_ID: "fixture-app" };
  let sent;
  const service = createProviders({ env, Auth: class { async getAccessToken() { return "fixture"; } },
    request: async (url, args) => {
      sent = { url, message: JSON.parse(args.body).message };
      return { status: 200, json: async () => ({}) };
    } });
  assert.equal(service.available("android", "production"), false);
  env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({ type: "service_account", project_id: env.FCM_PROJECT_ID,
    client_email: "push@fixture-app.iam.gserviceaccount.com", private_key:
      crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({type: "pkcs8", format: "pem"}) });
  assert.equal(service.available("android", "sandbox"), false);
  const row = { platform: "android", environment: "production" };
  assert.equal((await service.send(row, input.token, payload({order: owner, _id: "a".repeat(64)}))).state, "sent");
  assert.equal(sent.message.token, input.token);
  assert.equal(sent.message.android.notification.channel_id, "gymdrobe-orders");
  assert.equal(sent.url, "https://fcm.googleapis.com/v1/projects/fixture-app/messages:send");
});
