"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  eligible,
  limits,
  key,
  day,
  prepare,
  validateQuote,
  receipt,
} = require("../utils/purchasing/rules");
const { review, serialize, edits } = require("../utils/partner/manualLine");
const policy = {
  perOrderPaise: 100000,
  dailyPaise: 500000,
  minContributionPaise: 3000,
  maxShippingPaise: 5000,
  expensesPaise: 2000,
};
const supplier = {
  _id: "s",
  status: "active",
  verification: { status: "verified" },
  fulfillment: { dispatchToCustomer: true },
};
const source = {
  _id: "c",
  supplier: "s",
  origin: "https://example.co",
  dispatchConfirmed: true,
  pricingBasis: "retail",
  currency: "INR",
};
const variant = {
  id: "v",
  stock: 3,
  size: "L",
  color: "Blue",
  sourcePrice: 799,
  sku: "VAR",
};
const listing = {
  _id: "l",
  product: "p",
  connection: "c",
  canonical: "https://example.co/tee",
  source: { variants: [variant] },
  externalId: "ext",
  publicationState: "published",
  mrpMissing: false,
  lastVerified: new Date(),
};
const order = {
  status: "confirmed",
  deliveryMethod: "standard",
  delivery: { method: "standard" },
  metadata: { demo: false, inventoryReserved: true },
  refund: { status: "not-requested", submissionState: "not-started" },
  returnRequest: { status: "not-requested" },
  cancellation: { status: "not-cancelled" },
  shippingAddress: {
    fullName: "Customer",
    phone: "9000000000",
    addressLine: "Sample",
    city: "Example",
    state: "Example",
    pincode: "123456",
    email: "private@example.com",
  },
  payment: {
    status: "paid",
    method: "razorpay",
    gateway: "razorpay",
    amountDue: 0,
    totalAmount: 899,
    amountPaid: 899,
    grossCollected: 899,
    amountsReconciled: true,
    refundedAmount: 0,
    razorpayPaymentId: "pay_test",
    transactionId: "pay_test",
    razorpayOrderId: "order_test",
    verifiedAt: new Date(),
  },
  items: [
    {
      product: "p",
      price: 899,
      quantity: 1,
      sku: "VAR",
      selectedSize: "L",
      selectedColor: "Blue",
      sourcing: {
        sourceUnitPaise: 79900,
        manualRetail: true,
        supplier: "s",
        partnerListing: "l",
        connection: "c",
        variantId: "v",
      },
    },
  ],
  pricing: { currency: "INR", finalTotal: 899, shipping: 0 },
};
const line = { index: 0, status: "Awaiting purchase", version: 0 };
const input = {
  ...prepare(order, line, source, listing),
  reference: key("test", 0),
};
const quote = {
  quoteId: "signed-test-quote",
  reference: input.reference,
  pincode: "123456",
  payment: "business-prepaid",
  deliveryMethod: "standard",
  available: true,
  deliverable: true,
  currency: "INR",
  subscription: false,
  extras: false,
  items: [input.item],
  purchasePaise: 79900,
  shippingPaise: 3000,
  totalPaise: 82900,
  expiresAt: Date.now() + 60000,
};
test("Order requires verified supplier and complete bounded integer spending policy", () => {
  assert.equal(eligible(source, supplier), true);
  for (const changes of [
    { status: "blocked" },
    { verification: {} },
    { marketplaceAccount: "m" },
    { fulfillment: { dispatchToCustomer: false } },
  ])
    assert.equal(eligible(source, { ...supplier, ...changes }), false);
  assert.equal(eligible({ ...source, paused: true }, supplier), false);
  assert.deepEqual(limits(policy), policy);
  for (const change of [
    { dailyPaise: 9000 },
    { minContributionPaise: 0 },
    { expensesPaise: null },
    { expensesPaise: 1.1 },
    { maxShippingPaise: -1 },
    { perOrderPaise: NaN },
  ])
    assert.throws(() => limits({ ...policy, ...change }));
});
test("Order facts must be reconciled, eligible, fresh and reserved", () => {
  assert.equal(input.address.email, undefined);
  assert.equal(input.revenue, 89900);
  for (const change of [
    { status: "cancelled" },
    { metadata: { demo: true, inventoryReserved: true } },
    { returnRequest: { status: "approved" } },
    { refund: { status: "pending" } },
    { payment: { ...order.payment, method: "cod" } },
    { payment: { ...order.payment, verifiedAt: new Date(0) } },
    { payment: { ...order.payment, amountDue: 1 } },
    { shippingAddress: { ...order.shippingAddress, pincode: "123" } },
    { shippingAddress: { ...order.shippingAddress, addressLine: "*****" } },
    { shippingAddress: { ...order.shippingAddress, city: "-" } },
    { shippingAddress: { ...order.shippingAddress, state: "!" } },
    { deliveryMethod: "express" },
    { delivery: { method: "express" } },
    {
      shippingSnapshot: {
        destinationPincode: "654321",
        paymentMethod: "razorpay",
      },
    },
    {
      shippingSnapshot: {
        destinationPincode: "123456",
        paymentMethod: "cod-partial",
      },
    },
  ])
    assert.throws(() =>
      prepare({ ...order, ...change }, line, source, listing),
    );
  for (const change of [
    { mrpMissing: true },
    { publicationHold: true },
    { discontinued: true },
    { lastVerified: new Date(0) },
    { lastVerified: new Date(Date.now() + 86400000) },
    { lastVerified: "not a date" },
    { source: { variants: [variant, { ...variant, size: "S" }] } },
    { connection: "untrusted" },
  ])
    assert.throws(() =>
      prepare(order, line, source, { ...listing, ...change }),
    );
});
test("An exact prepaid single-item quote must cover approved overhead and supplier shipping", () => {
  assert.equal(validateQuote(input, policy, quote).totalPaise, 82900);
  for (const changes of [
    { items: [input.item, input.item] },
    { items: [{ ...input.item, size: "S" }] },
    { subscription: true },
    { extras: true },
    { pincode: "123457" },
    { deliverable: false },
    { payment: "cod" },
    { collectOnDelivery: true },
    { expiresAt: Date.now() },
    { totalPaise: 82901 },
    { currency: "USD" },
    { available: false },
    { purchasePaise: 81000, totalPaise: 84000 },
  ]) {
    assert.throws(() => validateQuote(input, policy, { ...quote, ...changes }));
  }
  for (const changes of [
    { expensesPaise: 5000 },
    { maxShippingPaise: 2000 },
    { perOrderPaise: 81900 },
  ]) {
    assert.throws(() => validateQuote(input, { ...policy, ...changes }, quote));
  }
});
test("New size, colour, ID, stock, SKU or source price cannot silently change the exact order", () => {
  for (const changes of [
    { color: "Black" },
    { size: "M" },
    { sku: "WRONG" },
    { id: "alt" },
    { stock: 0 },
    { stock: null, availability: false },
    { sourcePrice: 800 },
  ]) {
    assert.throws(() =>
      prepare(order, line, source, {
        ...listing,
        source: { variants: [{ ...variant, ...changes }] },
      }),
    );
  }
});
test("Supplier receipt must match reserved reference, paid amount and variant", () => {
  const accepted = {
    ...quote,
    paymentStatus: "paid",
    status: "accepted",
    supplierOrderNumber: "S-1",
  };
  const attempt = { ...input, purchasePaise: 79900, shippingPaise: 3000, totalPaise: 82900 };
  assert.equal(receipt(attempt, accepted).supplierOrderNumber, "S-1");
  for (const changes of [
    { currency: "USD" },
    { paymentStatus: "pending" },
    { status: "uncertain" },
    { items: [{ ...input.item, color: "Red" }] },
    { reference: "other" },
    { totalPaise: 1 },
    { payment: "cod" },
    { collectOnDelivery: true },
    { deliveryMethod: "express" },
    { extras: true },
    { duePaise: 10 },
    { subscription: true },
    { purchasePaise: 79999, shippingPaise: 2901 },
  ]) {
    assert.throws(() => receipt(attempt, { ...accepted, ...changes }));
  }
  assert.equal(key("test", 0), input.reference);
  assert.notEqual(key("test", 1), input.reference);
  assert.equal(day(Date.parse("2026-12-13T18:30:00Z")), "2026-12-14");
});
test("An uncertain purchase is never manually actionable and overdue shipping is flagged", () => {
  for (const status of ["Automatic purchasing", "Purchase reconciliation"]) {
    const locked = { ...line, status };
    const item = serialize(
      order,
      locked,
      review(order, locked, listing, source),
    );
    assert.equal(item.sourceUrl, null);
    assert.equal(item.deliveryText, "");
    assert.deepEqual(item.allowedStatuses, []);
    assert.throws(() =>
      edits(order, locked, {
        status: "Purchased",
        version: 0,
        purchaseAmount: 1,
        supplierOrderNumber: "dup",
      }),
    );
  }
  assert.equal(
    review(
      order,
      {
        ...line,
        status: "Shipped",
        purchasedAt: new Date(),
        expectedDeliveryDate: "2020-01-01",
      },
      listing,
      source,
    ).urgent,
    true,
  );
});
test("Address checks support Indian languages and matching delivery snapshots", () => {
  const { address } = prepare(
    {
      ...order,
      shippingSnapshot: {
        destinationPincode: "123456",
        paymentMethod: "razorpay",
      },
      shippingAddress: {
        ...order.shippingAddress,
        fullName: "അനു",
        addressLine: "വീട് 12",
        city: "കൊച്ചി",
        state: "കേരളം",
      },
    },
    line,
    source,
    listing,
  );
  assert.equal(address.city, "കൊച്ചി");
});

test("Duplicate review uses exact variants and quantities and skips unknown buyers", async () => {
  const { checkHistory, cart } = require("../utils/purchasing/history");
  const one = order.items[0];
  const pair = { ...one, quantity: 2 };
  const blue = { ...one, selectedColor: "Navy" };
  assert.notEqual(cart([one]), cart([pair]));
  assert.notEqual(cart([one]), cart([blue]));
  assert.notEqual(cart([pair]), cart([one, one]));
  assert.equal(cart([one, blue]), cart([blue, one]));
  assert.equal(cart([]), null);
  await checkHistory({ ...order, user: null, guestSession: null });
});

test("the authorized supplier keeps the same contract with full delivery details and no snapshot mutation", () => {
  const shippingAddress = Object.freeze({
    ...order.shippingAddress, locality: "East Side", district: "Example District",
  });
  const { address } = prepare({ ...order, shippingAddress }, line, source, listing);
  assert.equal(address.addressLine, "Sample, East Side, Example District");
  assert.equal(shippingAddress.addressLine, "Sample");
  assert.deepEqual(Object.keys(address), Object.keys(input.address));
  assert.equal(input.address.addressLine, "Sample");
  for (const change of [
    { locality: "West\nVillage" },
    { district: "x".repeat(101) },
    { addressLine: "x".repeat(495) },
  ]) {
    assert.throws(() => prepare({
      ...order, shippingAddress: { ...shippingAddress, ...change },
    }, line, source, listing), /Check delivery details/);
  }
});
