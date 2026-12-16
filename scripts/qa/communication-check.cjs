"use strict";

const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const Order = require("../../models/Order");
const worker = require("../../utils/communications/worker");

module.exports = async function check(server, customer, admin, order) {
  // Reuse the disposable loopback fixture. Never dispatch anything externally.
  assert.match(mongoose.connection.name, /^operations_[a-f0-9]{16}$/);
  assert.equal(mongoose.connection.host, "127.0.0.1");
  for (const Model of Object.values(require("../../models/Communication"))) await Model.init();
  const base = "http://127.0.0.1:" + server.address().port + "/messages";
  async function call(user, method = "GET", path = "", body) {
    const response = await fetch(base + path, {
      method,
      headers: {
        "Content-Type":"application/json",
        ...(user && { Authorization: "Bearer " + jwt.sign({ userId: String(user) }, process.env.JWT_SECRET) }),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    assert.doesNotMatch(JSON.stringify(data), /private-name|test-private|example\.test|sourceUnitPaise|shippingAddress/);
    if (user) assert.ok(response.ok, method + " " + path + " " + response.status);
    return data;
  }
  const auth = "Bearer " + jwt.sign({ userId: String(customer) }, process.env.JWT_SECRET);
  const forbidden = await fetch(base+"/preferences",{method:"PATCH",
    headers:{Authorization:auth,"Content-Type":"application/json"},body:JSON.stringify({founder:true})});
  assert.equal(forbidden.status,403);
  const first = await call(customer);
  assert.equal(first.unread, 0);
  assert.ok(!first.preferences.orders);
  await call(customer, "PATCH", "/preferences", { orders:true, payments:true, delivery:true, language:"ml" });
  assert.equal((await call(customer)).preferences.language, "ml");
  const id = new mongoose.Types.ObjectId();
  await Order.collection.insertOne({
    ...order, _id: id, checkoutToken: "C", orderNumber: "GD-TEST-203", status: "confirmed",
    createdAt: new Date(), updatedAt: new Date(),
  });
  const poll = async () => {
    await new Promise(resolve => setTimeout(resolve, 2200));
    await Promise.all([worker.tick(), worker.tick()]);
    return call(customer);
  };
  const inbox = await poll();
  assert.ok(inbox.unread > 0 && inbox.items.length > 0, "Missing consented order update");
  assert.equal(inbox.unread, inbox.items.length);
  assert.equal((await call(admin)).items.length, 0);
  const item = inbox.items[0];
  assert.ok(item.id);
  await call(customer, "POST", "/read", { all:true });
  assert.equal((await call(customer)).unread, 0);
  await call(customer, "DELETE", "/" + item.id);
  assert.ok(!(await call(customer)).items.some(message => message.id === item.id));
  // Simulate messages queued through the quiet hours. No push credentials or
  // device addresses are present in this disposable test database.
  const { Dispatch } = require("../../models/Communication");
  const owner = "u:" + customer;
  await call(customer, "PATCH", "/preferences", { stock:true, offers:true });
  await Dispatch.insertMany([
    { _id:"customer-stock", owner, topic:"stock" },
    { _id:"customer-offer", owner, topic:"offers" },
    { _id:"customer-order", owner, topic:"orders" },
    { _id:"admin-stock", owner:"u:" + admin, topic:"stock" },
  ].map(row => ({...row, status:"queued", due:new Date(Date.now() + 3600000)})));
  const state = async key => (await Dispatch.findById(key)).status;
  await call(customer, "PATCH", "/preferences", { stock:false });
  assert.equal(await state("customer-stock"), "suppressed");
  assert.equal(await state("customer-offer"), "queued");
  assert.equal(await state("customer-order"), "queued");
  assert.equal(await state("admin-stock"), "queued");
  await call(customer, "PATCH", "/preferences", { orders:false, payments:false, delivery:false });
  assert.equal(await state("customer-order"), "suppressed");
  await call(customer, "PATCH", "/preferences", { push:false });
  assert.equal(await state("customer-offer"), "suppressed");
  assert.equal(await state("admin-stock"), "queued");
  console.info("PASS queued sends suppressed by purpose and channel after withdrawal, other accounts untouched.");
  await Order.collection.updateOne({_id:id}, {$set:{status:"shipped", updatedAt:new Date()}});
  const withdrawn = await poll();
  assert.equal(withdrawn.unread, 0);
  assert.ok(!withdrawn.items.some(message => message.id === item.id));
  console.info("PASS customer opt-in, locale, account isolation, concurrent worker ticks, read, delete, revocation.");
};
