"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once } = require("node:events");

const auth = require("../middleware/authMiddleware");
const inventory = require("../utils/promotionProducts");
const { Control, Campaign, Event } = require("../models/BrandPromotion");
const Partner = require("../models/PromotionPartner");

const id = "aa1234567890123456789012";
const owner = "bb1234567890123456789012";

test("HTTP control, public visibility and partner reporting respect separate permissions", async t => {
  // Stub only the database and signed-in identity. Never use a real catalogue or order.
  const admin = "cc1234567890123456789012";
  t.mock.method(auth, "protect", (req, res, next) => {
    const actor = req.get("test-actor");
    if (!actor) return res.sendStatus(401);
    req.user = { _id: actor, role: actor === admin ? "admin" : "customer" };
    next();
  });
  const query = data => ({ lean: async () => data, select() { return this; }, sort() { return this; } });
  const row = {
    _id: id, state: "published", version: 2, placements: ["home"],
    startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() + 86400000),
    brand: "Test studio", sponsored: true, headline: "Training edit", cta: "Shop now",
    history: [{ actor: admin }], productIds: [], name: "Internal test name",
  };
  const application = {
    owner, stage: "approved", campaignId: id, approvedAt: new Date(), campaignRevision: 2,
  };
  let stock = true;
  const control = { paused: false };
  const active = () => row.state === "published" && row.endsAt > new Date();
  t.mock.method(inventory, "promotionProducts", async () => stock ? [{ id, name: "Test product" }] : []);
  t.mock.method(Control, "findById", () => query(control));
  t.mock.method(Campaign, "find", () => query(active() ? [row] : []));
  t.mock.method(Campaign, "findOne", filter => query(filter.version && filter.version !== row.version ? null : row));
  t.mock.method(Campaign, "exists", filter => active() && (!filter.version || filter.version === row.version));
  t.mock.method(Campaign, "findOneAndUpdate", (filter, change) => {
    if (filter.version !== row.version) return query(null);
    Object.assign(row, change.$set);
    row.version += change.$inc.version;
    return query(row);
  });
  t.mock.method(Partner, "find", filter => query(filter.owner === owner ? [application] : []));
  t.mock.method(Event, "countDocuments", () => 2);
  const events = new Map();
  t.mock.method(Event, "updateOne", (filter, change) => events.set(filter._id, change.$setOnInsert));

  const app = express().use(express.json());
  app.use("/api/promotions", require("../routes/promotionPartners"));
  app.use("/api/promotions", require("../routes/brandPromotions"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/api/promotions";
  const send = (suffix, actor = "", method = "GET", body, headers = {}) => fetch(url + suffix, {
    headers: { "Content-Type": "application/json", "test-actor": actor, ...headers },
    method, body: JSON.stringify(body),
  });
  const list = async () => (await (await send("?placement=home")).json()).campaigns;
  const reports = async actor => (await (await send("/partners", actor)).json()).applications;
  assert.equal((await send("/admin")).status, 401);
  assert.equal((await send("/admin/partners", owner)).status, 403);
  assert.equal((await send("/admin/layout", owner, "PATCH", {})).status, 403);
  assert.equal((await send("/admin/" + id, owner, "PATCH", { version: 2, action: "pause" })).status, 403);
  const [campaign] = await list();
  assert.equal(campaign.sponsored, true);
  assert.equal(campaign.history, undefined);
  assert.equal(campaign.name, undefined);
  assert.equal((await reports(owner))[0].report.liveId, id);
  assert.deepEqual(await reports("different"), []);
  const event = { type: "impression", placement: "home", eventId: "random-view-123456" };
  for (let i = 0; i < 2; i++) {
    assert.equal((await send("/" + id + "/events", "", "POST", event)).status, 204);
  }
  assert.equal(events.size, 1);
  assert.equal(JSON.stringify([...events]).includes(event.eventId), false);
  await send("/" + id + "/events", "", "POST", { ...event, type: "click" }, { DNT: "1" });
  assert.equal(events.size, 1);
  stock = false;
  assert.deepEqual(await list(), []);
  assert.equal((await send("/" + id)).status, 404);
  stock = true;
  control.paused = true;
  assert.deepEqual(await list(), []);
  assert.equal((await send("/" + id)).status, 404);
  control.paused = false;
  const change = (version, action) => send("/admin/" + id, admin, "PATCH", { version, action });
  assert.equal((await change(2, "pause")).status, 200);
  assert.equal((await change(2, "resume")).status, 409);
  assert.equal((await change(3, "resume")).status, 200);
  assert.equal((await reports(owner))[0].report, undefined);
  assert.equal((await list()).length, 1);
});
