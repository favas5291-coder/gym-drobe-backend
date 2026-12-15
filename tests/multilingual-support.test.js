"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { answer, priority, assistance } = require("../utils/orderAssistance");

test("English, Hindi and Malayalam answers use recorded facts and no guessed dates", () => {
  const order = { status: "shipped", directShipments: [{ status: "in-transit" }] };
  for (const [message, pattern] of [
    ["Where is my order?", /in transit/],
    ["मेरा ऑर्डर कहाँ है?", /रास्ते में/],
    ["എന്റെ ഓർഡർ എവിടെയാണ്?", /വഴിയിൽ/],
  ]) {
    const response = answer({ order, message });
    assert.match(response.reply, pattern);
    assert.doesNotMatch(response.reply, /\d{4}/);
    assert.equal(response.priority, undefined);
  }
  assert.match(answer({ order, language: "hi", message: "Track my parcel" }).reply, /रास्ते में/);
  assert.match(answer({ order, language: "en", message: "എവിടെയാണ്?" }).reply, /in transit/);
  assert.match(
    answer({ order, language: "unsupported", message: "Track my parcel" }).reply,
    /in transit/,
  );
});

test("unresolved complaints and exceptional cases go to the existing review inbox", () => {
  for (const message of [
    "I was overcharged",
    "still unresolved",
    "I need dosage advice",
    "दो बार पैसे कट गए",
    "सामान खराब है",
    "समाधान नहीं हुआ",
    "ഇതുവരെ കിട്ടിയില്ല",
    "തെറ്റായ ഉൽപ്പന്നം",
    "പ്രശ്നം പരിഹരിച്ചിട്ടില്ല",
    "My पैसे कटे दो बार",
    "ആരോഗ്യ പ്രശ്നമുണ്ട്",
  ]) {
    assert.equal(priority(message), true, message);
    assert.equal(answer({ message, language: "en" }).priority, "review", message);
  }
  assert.equal(priority("What sizes do you offer?"), false);
  const order = { status: "processing", tracking: { exception: { type: "delay" } } };
  assert.equal(answer({ order, message: "ഡെലിവറി എപ്പോൾ?" }).priority, "review");
});

test("local-language cancellation after fulfilment requires review and cannot change the order", async () => {
  const order = Object.freeze({ status: "processing", directShipments: [{}] });
  for (const message of ["Cancel this", "ऑर्डर रद्द करना है", "റദ്ദാക്കണം"]) {
    const response = await assistance({ subject: "Order", message }, order);
    assert.equal(response.priority, "review");
    assert.equal(order.status, "processing");
  }
});

test("support uses payment states, never private payment values, and does not promise a refund", () => {
  const order = {
    payment: { amountPaid: 991, status: "paid" },
    refund: { status: "pending", amount: 883 },
  };
  const refund = answer({ order, message: "मेरे रिफ़ंड की स्थिति क्या है?" });
  assert.match(refund.reply, /लंबित/);
  assert.doesNotMatch(refund.reply, /883|991/);
  assert.equal(refund.priority, "review");
  const receipt = answer({ order, message: "പേയ്മെന്റ് നില" });
  assert.match(receipt.reply, /അടച്ചു/);
  assert.doesNotMatch(receipt.reply, /883|991/);
  assert.equal(receipt.priority, "review");
});

test("size and colour guidance uses only supplied product facts and separates comparison help", () => {
  const product = { sizes: ["XL"], colors: ["Red"], material: "Cotton", catalogueOnly: true };
  assert.match(
    answer({ product, message: "സൈസ് അറിയണം" }).reply,
    /ഓർഡർ ചെയ്യാനാവില്ല.*Cotton.*XL.*Red/,
  );
  assert.match(answer({ product, message: "तुलना कैसे करें?" }).reply, /Compare product/);
  assert.match(answer({ message: "റിട്ടേൺ വേണം" }).reply, /My orders/);
});

test("support uses the authenticated owner, never a supplied account ID, before disclosing order records", async (t) => {
  const controller = require("../middleware/controllers/supportController");
  const Order = require("../models/Order");
  const Ticket = require("../models/SupportTicket");
  const customer = { _id: "a".repeat(24), role: "customer", email: "customer@example.test" };
  const owned = "GD-100";
  const request = {
    user: customer,
    body: {
      user: "b".repeat(24),
      language: "hi",
      orderId: "GD-OTHER",
      requestId: "test-delivery-request",
      subject: "Shipping",
      message: "Where is my order?",
    },
  };
  const response = {
    set() {},
    status(value) {
      this.code = value;
      return this;
    },
    json(value) {
      this.data = value;
    },
  };
  t.mock.method(Ticket, "findOne", async () => null);
  const created = t.mock.method(Ticket, "create", async (payload) => ({
    _id: "fixture",
    ...payload,
  }));
  const lookup = t.mock.method(Order, "findOne", (filter) => ({
    select() {
      return this;
    },
    async lean() {
      return filter.$or[0].orderNumber === owned ? { status: "processing" } : null;
    },
  }));
  await controller.createTicket(request, response);
  assert.equal(lookup.mock.calls[0].arguments[0].user, customer._id);
  assert.equal(response.code, 400);
  assert.equal(response.data.ticket, undefined);
  assert.equal(created.mock.callCount(), 0);
  request.body.orderId = owned;
  await controller.createTicket(request, response);
  assert.equal(response.code, 201);
  assert.match(response.data.ticket.messages.find((m) => m.automatic).text, /प्रक्रिया में/);
  request.body.message = "मेरे पैसे दो बार कट गए";
  await controller.createTicket(request, response);
  assert.equal(response.data.ticket.priority, "review");
});
