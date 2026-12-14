"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { notify, failures } = require("../utils/operations/alerts");

function fixture() {
  const state = {},
    sent = [];
  const store = {
    findOneAndUpdate(query, update) {
      return {
        async lean() {
          if (state.until > query.until.$lte)
            throw Object.assign(Error("busy"), { code: 11000 });
          Object.assign(state, update.$set);
          return { ...state };
        },
      };
    },
    async updateOne(query, update) {
      if (query.token !== state.token) return { matchedCount: 0 };
      Object.assign(state, update.$set);
      return { matchedCount: 1 };
    },
  };
  function run(minutes, groups = {}, override = {}) {
    return notify({
      now: new Date(1700000000000 + minutes * 60000),
      email: "Admin@example.invalid",
      store,
      admin: async (query) => {
        assert.deepEqual(query, {
          email: "admin@example.invalid",
          role: "admin",
          isActive: true,
        });
        return true;
      },
      read: async () => groups,
      send: async (msg) => sent.push(msg),
      ...override,
    });
  }
  return { run, sent, state };
}

test("missing recipient, multiple recipients and non-admin mailboxes never send", async () => {
  const { run, sent } = fixture();
  const groups = { support: ["secret"] };
  assert.equal(await run(0, groups, { email: "" }), false);
  for (const email of [
    "a@example.com,b@example.com",
    "a@example.com\r\nBcc:b@example.com",
  ]) {
    await assert.rejects(run(1, groups, { email }), /Invalid operations/);
  }
  await assert.rejects(
    run(2, groups, { admin: async () => null }),
    /Admin mailbox/,
  );
  assert.equal(sent.length, 0);
});

test("workers coalesce concurrent alerts into one counts-only message and persist anonymous keys", async () => {
  const { run, sent, state } = fixture();
  const groups = {
    urgent: [["secret:stock", "secret:negative", "secret:price"]],
    uncertain: ["secret"],
    integrations: ["secret"],
    workers: ["secret"],
    support: Array.from({ length: 101 }, (_, i) => "secret" + i),
  };
  await Promise.all([run(0, groups), run(0, groups)]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Urgent fulfilment lines — 1/);
  assert.match(sent[0].text, /Open cases requiring review — 100\+/);
  assert.match(sent[0].text, /admin\/operations/);
  assert.doesNotMatch(JSON.stringify({ state, sent }), /secret/);
  assert.ok(state.active.every((k) => /^[a-f0-9]{64}$/.test(k)));
  assert.equal(await run(30, groups), false);
  assert.equal(await run(31, { urgent: [["secret:price"]] }), false);
  assert.equal(
    await run(32, { urgent: [["secret:price", "secret:stock"]] }),
    true,
  );
});

test("cooldown holds new incidents until a later poll and recovery allows recurrence", async () => {
  const { run, sent } = fixture();
  assert.equal(await run(0, { uncertain: ["a"] }), true);
  assert.equal(await run(1, { uncertain: ["b"] }), false);
  assert.equal(await run(5, { uncertain: ["b"] }), true);
  assert.equal(await run(10, {}), false);
  assert.equal(await run(11, { uncertain: ["b"] }), true);
  assert.equal(sent.length, 3);
});

test("lease loss fences outbound messages, ambiguous sends remain suppressed, definite rejection retries", async () => {
  const { run, sent, state } = fixture();
  const groups = { uncertain: ["a"] };
  assert.equal(
    await run(0, groups, {
      read: async () => {
        state.token = "other";
        return groups;
      },
    }),
    false,
  );
  await assert.rejects(
    run(3, groups, {
      send: async () => {
        throw Error("ambiguous");
      },
    }),
    /unconfirmed/,
  );
  assert.equal(await run(10, groups), false);
  assert.equal(sent.length, 0);
  await run(11);
  await assert.rejects(
    run(12, groups, {
      send: async () => {
        throw Object.assign(Error("rejected"), { definite: true });
      },
    }),
    /unconfirmed/,
  );
  assert.equal(await run(17, groups), true);
});

test("worker alerts distinguish stale, unconfigured, paused and recovered services", () => {
  const now = 1700000000000;
  const data = {
    operators: [
      { _id: "inventory", heartbeat: new Date(now), errorAt: new Date(now) },
    ],
    inventory: true,
    pricing: false,
    finance: { heartbeat: new Date(now) },
    purchasing: true,
    control: { paused: true },
    pending: true,
  };
  assert.deepEqual(failures(data, now, false), ["inventory"]);
  data.operators[0].recoveredAt = new Date(now);
  assert.deepEqual(failures(data, now, true), ["fulfilment"]);
  data.control.paused = false;
  assert.deepEqual(failures(data, now + 600000, true), [
    "inventory",
    "finance",
    "purchasing",
    "fulfilment",
  ]);
});

test("bounded reads cover open escalations, active risks and changed price, stock and loss warnings", async (t) => {
  const { Line, Monitor } = require("../models/ManualFulfilment");
  const { Lease } = require("../models/Operations");
  const { Connection, Operator } = require("../models/PartnerImport");
  const { Control, Policy, Attempt } = require("../models/Purchasing");
  const Ticket = require("../models/SupportTicket");
  const warning = { _id: "private-1", alerts: ["The source price increased."] };
  function cursor(items) {
    return {
      select() {
        return this;
      },
      sort() {
        return this;
      },
      limit(n) {
        assert.equal(n, 101);
        return this;
      },
      maxTimeMS(ms) {
        assert.equal(ms, 4000);
        return this;
      },
      lean() {
        return Promise.resolve(items);
      },
    };
  }
  for (const model of [Connection, Line, Policy]) {
    t.mock.method(model, "exists", () => ({ maxTimeMS: () => null }));
  }
  for (const model of [Monitor, Control, Lease]) {
    t.mock.method(model, "findById", () =>
      cursor({ heartbeat: new Date(1700000000000 + 15 * 60000) }),
    );
  }
  for (const [model, query] of [
    [Line, { urgent: true }],
    [Attempt],
    [Ticket, { status: "open", priority: "review" }],
    [Connection],
    [Operator],
  ]) {
    t.mock.method(model, "find", (filter) => {
      if (model === Attempt)
        assert.ok(["review", "uncertain"].includes(filter.status));
      if (query) assert.deepEqual(filter, query);
      return cursor(model === Operator ? [] : [warning]);
    });
  }
  const { run, sent } = fixture();
  const check = (min) => run(min, {}, { read: undefined });
  assert.equal(await check(0), true);
  warning.alerts.push("Insufficient stock for the ordered option.");
  assert.equal(await check(5), true);
  warning.alerts.push("Expected contribution is negative.");
  assert.equal(await check(10), true);
  warning.alerts.shift();
  assert.equal(await check(15), false);
  assert.equal(sent.length, 3);
  assert.match(sent[0].text, /Supplier purchases needing review — 1/);
  assert.match(sent[0].text, /Catalogue connections with errors — 1/);
  assert.match(sent[0].text, /Open cases requiring review — 1/);
  assert.doesNotMatch(
    JSON.stringify(sent),
    /private|contribution|price increased|stock/,
  );
});
