"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { proposal, view } = require("../routes/promotionPartners");

const sample = {
  accepted: true, programme: "creator", category: "Powerlifting", displayName: "Test",
  website: "https://example.org/about", objective: "Strength training", pricing: "Discuss terms",
};

test("an application cannot grant promotional access or attribute itself to another account", () => {
  const result = proposal({ ...sample, owner: "another", stage: "approved", reply: "yes",
    campaignId: "owned-by-someone-else", commission: 50 });
  assert.equal(result.stage, "submitted");
  assert.equal(result.reply, "");
  for (const key of ["owner", "campaignId", "commission"]) assert.equal(Object.hasOwn(result, key), false);
  assert.throws(() => proposal({ ...sample, accepted: false }));
  assert.throws(() => proposal({ ...sample, programme: "administrator" }));
  assert.throws(() => proposal({ ...sample, budget: "-1" }));
});

test("partner links are public HTTPS pages with no credentials or tracking query", () => {
  for (const website of ["//other.org", "https://person@example.org/", "javascript:alert(1)",
    "https://example.org/?customer=1", "https://127.0.0.1/", "http://example.org/"]) {
    assert.throws(() => proposal({ ...sample, website }));
  }
  assert.equal(proposal({ ...sample, programme: "brand", budget: "500" }).budget, "500");
});

test("private ownership, notes and assignment never pass through the applicant view", () => {
  const visible = view({ ...sample, history: [{}], owner: "other", campaignId: "secret", notes: "hidden" });
  for (const key of ["owner", "history", "campaignId", "notes"]) assert.equal(Object.hasOwn(visible, key), false);
});
