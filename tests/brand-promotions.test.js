"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { draft, status, transition, matches, conflicts, publicCampaign } =
  require("../utils/brandPromotions");

function fixture(changes = {}) {
  return {
    _id: "abc", state: "published",
    ...draft({
      name: "Spring edit", brand: "Studio", kind: "launch", sponsored: false,
      placements: ["home", "brand"], headline: "Training layers", cta: "Explore",
      startsAt: "2030-04-01T09:00:00+05:30", endsAt: "2030-04-02T09:00:00+05:30",
      ...changes,
    }),
  };
}
const start = new Date("2030-04-01T03:30:00Z");
const end = new Date("2030-04-02T03:30:00Z");

test("the server honours IST boundaries without an expiry job", () => {
  const row = fixture();
  assert.equal(status(row, new Date(+start - 1)), "scheduled");
  assert.equal(status(row, start), "active");
  assert.equal(status(row, new Date(+end - 1)), "active");
  assert.equal(status(row, end), "expired");
  assert.throws(() => transition(row, "pause", end));
});

test("only manual resume can restore an eligible pause", () => {
  const row = { ...fixture(), state: "draft" };
  assert.throws(() => transition(row, "resume", start));
  row.state = transition(row, "publish", start);
  row.state = transition(row, "pause", start);
  assert.equal(status(row, start), "paused");
  assert.throws(() => transition(row, "publish", start));
  assert.throws(() => transition(row, "resume", end));
  row.state = transition(row, "resume", start);
  assert.equal(status(row, start), "active");
  row.state = transition(row, "end", start);
  assert.throws(() => transition(row, "resume", start));
});

test("draft processing discards authority and invalid value types", () => {
  const row = draft({ name: "Studio", brand: "Fitness", kind: "sponsored",
    state: "published", sponsored: false, version: 80, metrics: { impressions: 50 } });
  assert.equal(row.sponsored, true);
  assert.equal(row.state, undefined);
  assert.equal(row.version, undefined);
  assert.equal(row.metrics, undefined);
  assert.throws(() => fixture({ startsAt: "2030-04-01T09:00:00" }));
  assert.throws(() => fixture({ startsAt: end.toISOString() }));
  assert.throws(() => fixture({ priority: 1000 }));
  assert.throws(() => fixture({ productIds: ["wrong"] }));
  assert.throws(() => fixture({ placements: ["elsewhere"] }));
  assert.throws(() => fixture({ sponsored: "false" }));
  assert.throws(() => fixture({ brand: { name: "invalid" } }));
});

test("campaign selection cannot create discounts or unsafe media links", () => {
  for (const image of ["//untrusted.invalid", "javascript:alert(1)", "data:abc", "https://x:y@host.invalid/a"]) {
    assert.throws(() => fixture({ image }));
  }
  for (const headline of ["Save 30%", "₹399", "Free gift", "Coupon"]) {
    assert.throws(() => transition({ ...fixture({ headline }), state: "draft" }, "publish", start));
  }
});

test("search, brand and category placements stay relevant", () => {
  const row = fixture({ category: "Gym Bags" });
  assert.ok(matches(row, { placement: "brand", brand: "STUDIO" }));
  assert.equal(matches(row, { placement: "brand", brand: "A" }), false);
  assert.ok(matches(row, { placement: "category", category: "gym-bags" }));
  assert.equal(matches(row, { placement: "category", category: "T-shirts" }), false);
  assert.ok(matches(row, { placement: "search", q: "studio training" }));
  assert.equal(matches(row, { placement: "search", q: "phone" }), false);
});

test("only overlapping active slots count as conflicts", () => {
  const row = fixture();
  const other = { ...row, _id: "other", name: "Next" };
  assert.deepEqual(conflicts(row, [row, other], start), ["Next"]);
  assert.deepEqual(conflicts(row, [{ ...other, state: "paused" }], start), []);
  assert.deepEqual(conflicts(row, [{ ...other, startsAt: end }], start), []);
});

test("public output excludes administration, analytics and product allowlists", () => {
  const payload = publicCampaign({ ...fixture(), history: [{}], metrics: {}, supplierCost: 1 }, []);
  for (const key of ["history", "metrics", "supplierCost", "productIds", "name", "priority"]) {
    assert.equal(Object.hasOwn(payload, key), false);
  }
});

test("category slots need a target and legitimate product names can contain Off", () => {
  const row = { ...fixture({ placements: ["category"], headline: "Off Duty Hoodie" }), state: "draft" };
  assert.throws(() => transition(row, "publish", start));
  assert.equal(transition({ ...row, category: "Hoodies" }, "publish", start), "published");
});
