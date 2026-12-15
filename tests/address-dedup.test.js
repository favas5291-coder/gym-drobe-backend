"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Address = require("../models/Address");
const { createAddress, updateAddress, getAddresses } =
  require("../middleware/controllers/addressController");

const user = "507f1f77bcf86cd799439011";
const saved = {
  fullName: "Example Customer",
  email: "buyer@example.test",
  phone: "9000000000",
  addressLine: "Apartment 4, Test Street",
  landmark: "West gate",
  locality: "Test Nagar",
  city: "Test Town",
  district: "Test District",
  state: "Kerala",
  pincode: "673585",
  label: "Home",
};

async function request(handler, body, id) {
  let status;
  return handler({ user: { _id: user }, body, params: { id } }, {
    status(value) { status = value; return this; },
    json(data) { return { status, ...data }; },
  });
}

function candidates(t, rows) {
  t.mock.method(Address, "find", (filter) => {
    assert.equal(filter.user, user);
    return { sort: async () => rows };
  });
}

test("legacy address saves are idempotent across harmless spelling and phone formatting changes", async (t) => {
  const row = new Address({ ...saved, user, isDefault: true });
  candidates(t, [row]);
  const result = await request(createAddress, {
    ...saved,
    email: "BUYER@example.test",
    addressLine: "  Apartment 4,  TEST STREET ",
    phone: "+91 90000-00000",
    label: "",
  });
  assert.equal(result.status, 200);
  assert.equal(result.address.id, String(row._id));
  assert.equal(result.address.isDefault, true);
  const list = await request(getAddresses);
  assert.deepEqual(list.addresses, [result.address]);
  for (const [key, value] of Object.entries(saved)) {
    assert.equal(result.address[key], value);
  }
  assert.equal("addressKey" in result.address, false);
  assert.equal("user" in result.address, false);
});

test("contact, unit, locality and label differences are preserved", async (t) => {
  candidates(t, [new Address({ ...saved, user })]);
  t.mock.method(Address, "exists", async () => true);
  const keys = new Set();
  t.mock.method(Address, "create", async (payload) => {
    assert.equal(payload.user, user);
    assert.match(payload.addressKey, /^[a-f0-9]{64}$/);
    assert.ok(!keys.has(payload.addressKey));
    keys.add(payload.addressKey);
    return new Address(payload);
  });
  for (const change of [
    { fullName: "Other Customer" }, { phone: "9000000001" }, { email: "other@example.test" },
    { addressLine: "Apartment 4B, Test Street" }, { label: "Work" }, { locality: "Other" },
    { district: "Other" }, { landmark: "North gate" }, { city: "Other" }, { pincode: "673586" },
    { state: "Other" },
  ]) {
    const result = await request(createAddress, { ...saved, ...change, user: "other", addressKey: "fake" });
    assert.equal(result.status, 201);
    assert.equal(result.address.isDefault, false);
    assert.equal("addressKey" in result.address, false);
  }
});

test("concurrent duplicate creates reuse the winner within this account", async (t) => {
  const index = Address.schema.indexes().find(([fields]) => fields.addressKey);
  assert.deepEqual(index[0], { user: 1, addressKey: 1 });
  assert.equal(index[1].unique, true);
  assert.ok(index[1].partialFilterExpression);
  candidates(t, []);
  t.mock.method(Address, "exists", async () => false);
  let winner;
  t.mock.method(Address, "create", async (payload) => {
    winner = new Address(payload);
    throw Object.assign(new Error("Conflict"), { code: 11000 });
  });
  t.mock.method(Address, "findOne", async (query) => {
    assert.deepEqual(query, { user, addressKey: winner.addressKey });
    return winner;
  });
  const response = await request(createAddress, saved);
  assert.equal(response.status, 200);
  assert.equal(response.address.id, String(winner._id));
  assert.equal(response.address.isDefault, true);
});

test("an edit cannot replace a different contact with an existing duplicate", async (t) => {
  const original = new Address({ ...saved, user, phone: "9000000001" });
  candidates(t, [new Address({ ...saved, user })]);
  t.mock.method(Address, "findOne", async () => original);
  const response = await request(updateAddress, { phone: saved.phone }, original._id);
  assert.equal(response.status, 409);
  assert.equal(original.phone, "9000000001");
});

test("invalid PIN, locality, district and phone are refused before saving", async () => {
  for (const change of [
    { pincode: "001100" }, { locality: "x".repeat(101) },
    { district: "district\ninvalid" }, { phone: "1234567890" },
  ]) {
    const result = await request(createAddress, { ...saved, ...change });
    assert.equal(result.status, 400);
    assert.ok(result.errors[Object.keys(change)[0]]);
  }
});
