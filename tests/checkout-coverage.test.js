"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { checkoutDelivery } = require("../utils/checkoutDelivery");

const expiry = new Date(Date.now() + 300000).toISOString();
const coverage = JSON.stringify({validUntil:expiry, standard:["673001"], express:["673001","673585"], cod:["673001"]});
function check(pin, method, payment, source = coverage) {
  return checkoutDelivery([{id:1}], [{id:1}], pin, method, payment, source);
}
test("Postal validity alone cannot confirm carrier or COD availability", () => {
  assert.equal(check("673001", "standard", "razorpay", "").courierCoverageConfirmed, false);
  const review = check("673001", "standard", "cod-partial");
  assert.equal(review.courierCoverageConfirmed, true);
  assert.equal(review.validUntil, expiry);
  assert.equal(check("673585", "express").codAvailable, false);
  assert.throws(() => check("673585", "express", "cod-partial"), {code:"PIN_PREPAID_REQUIRED"});
  assert.throws(() => check("673585", "standard"), /Choose express/);
  assert.throws(() => check("673586", "standard"), /cannot be delivered/);
});
test("Expired and malformed carrier records cannot silently enable delivery", () => {
  for (const invalid of ["bad", coverage.replace(expiry, "2020-01-01T00:00:00Z"), coverage.replace("673001","673")]) {
    assert.throws(() => check("673001","standard","razorpay",invalid), {code:"DELIVERY_COVERAGE_UNAVAILABLE"});
  }
});
