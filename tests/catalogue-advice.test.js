const test = require("node:test");
const assert = require("node:assert/strict");
const { review, classifier } = require("../utils/partner/catalogueReview");
test("private model needs independent agreement and ignores colour alone", () => {
  const a = { name: "Classic training pants", category: "Joggers" };
  const b = { name: "Original training pants", category: "Joggers" };
  assert.equal(
    classifier([a, b])("Signature training pants in black"),
    "Joggers",
  );
  assert.equal(classifier([a, a])("Classic training pants"), undefined);
  assert.equal(
    classifier([a, b, { ...a, category: "Other" }])("Classic training pants"),
    undefined,
  );
  assert.equal(classifier([a, b])("Black"), undefined);
});
test("outliers are within-brand advice only and leak no price, supplier or customer data", () => {
  const r = {
    connection: "a",
    category: "Shirts",
    name: "shirt",
    amount: 89900,
    private: "secret",
  };
  const rows = [
    ...Array(12).fill(r),
    { ...r, connection: "b", amount: 499900 },
    { ...r, amount: 499900 },
  ];
  const result = review(rows, []);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].connection, "a");
  assert.doesNotMatch(JSON.stringify(result), /secret|499900/);
  assert.equal(rows.at(-1).amount, 499900);
});
