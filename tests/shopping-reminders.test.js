const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const S = require("../utils/reminders/service");
test("contact verification is channel specific and delivery defaults off", () => {
  assert.equal(
    S.contact("email", "Shopper+Bag@Gmail.com"),
    "shopper+bag@gmail.com",
  );
  assert.equal(S.contact("whatsapp", "+91 98765 43210"), "+919876543210");
  assert.throws(() => S.contact("whatsapp", "9876543210"));
  assert.throws(() => S.contact("email", "bob@example.com\nother"));
  assert.equal(S.liveGate(), false);
});
test("signed webhooks require the configured secret and the original body", () => {
  const payload = Buffer.from('{"event":"status"}');
  process.env.REMINDER_WA_APP_SECRET = "fixture-only-secret";
  const sig =
    "sha256=" +
    crypto
      .createHmac("sha256", process.env.REMINDER_WA_APP_SECRET)
      .update(payload)
      .digest("hex");
  assert.equal(S.provider.signature(payload, sig), true);
  assert.equal(S.provider.signature(Buffer.from("{}"), sig), false);
  assert.equal(S.provider.signature(payload, undefined), false);
});
test("WhatsApp sender and template language must match live provider records", async (t) => {
  Object.assign(process.env, {
    REMINDER_WA_PHONE_ID: "phone",
    REMINDER_WA_BUSINESS_ID: "business",
    REMINDER_WA_TOKEN: "fixture",
    REMINDER_WA_WEBHOOK_TOKEN: "fixture",
    REMINDER_WA_LANGUAGE: "en",
    REMINDER_WA_PRODUCT_TEMPLATE: "view",
    REMINDER_WA_CART_TEMPLATE: "cart",
    REMINDER_WA_VERIFICATION_TEMPLATE: "verify",
  });
  let phone = "+1 555 555 1111",
    state = "PENDING";
  t.mock.method(global, "fetch", async (url) => ({
    ok: true,
    json: async () =>
      String(url).includes("message_templates")
        ? {
            data: [
              {
                name: new URL(url).searchParams.get("name"),
                language: "en",
                status: state,
                components: [
                  {
                    type: "BODY",
                    text:
                      new URL(url).searchParams.get("name") === "view"
                        ? "{{1}} {{2}} STOP"
                        : "{{1}} STOP",
                  },
                ],
              },
            ],
          }
        : String(url).includes("/phone_numbers")
          ? { data: [{ id: "phone", display_phone_number: phone }] }
          : { display_phone_number: phone },
  }));
  assert.equal((await S.provider.status("whatsapp")).ready, false);
  phone = "+91 85908 46237";
  assert.equal((await S.provider.status("whatsapp")).ready, false);
  state = "APPROVED";
  assert.equal((await S.provider.status("whatsapp")).ready, true);
});
