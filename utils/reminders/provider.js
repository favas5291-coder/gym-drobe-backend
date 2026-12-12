const crypto = require("node:crypto");
const mail = require("../sendEmail");
const intended = "+918590846237";
const env = process.env;
const num = (x) => String(x || "").replace(/\D/g, "");
const graph = () =>
  "https://graph.facebook.com/" + (env.REMINDER_GRAPH_VERSION || "v23.0");
async function meta(path, options = {}) {
  const res = await fetch(graph() + "/" + path, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: "Bearer " + env.REMINDER_WA_TOKEN,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok)
    throw Object.assign(Error("WhatsApp provider rejected the request"), {
      definite: res.status >= 400 && res.status < 500 && res.status !== 408,
    });
  return res.json();
}
const template = (kind) =>
  env["REMINDER_WA_" + kind.toUpperCase() + "_TEMPLATE"];
async function status(channel) {
  try {
    if (channel === "email") {
      await mail.verifyReminderSender();
      return { ready: true, sender: env.EMAIL_FROM };
    }
    if (
      !env.REMINDER_WA_PHONE_ID ||
      !env.REMINDER_WA_BUSINESS_ID ||
      !env.REMINDER_WA_TOKEN ||
      !env.REMINDER_WA_APP_SECRET ||
      !env.REMINDER_WA_WEBHOOK_TOKEN ||
      !env.REMINDER_WA_LANGUAGE
    )
      throw Error("WhatsApp credentials, webhook or language missing");
    if (num(env.REMINDER_WA_DISPLAY_NUMBER || intended) !== num(intended))
      throw Error("Unexpected configured business number");
    const phone = await meta(
      encodeURIComponent(env.REMINDER_WA_PHONE_ID) +
        "?fields=display_phone_number",
    );
    if (num(phone.display_phone_number) !== num(intended))
      throw Error(
        "WhatsApp phone ID does not match the intended business number",
      );
    const phones = await meta(
      encodeURIComponent(env.REMINDER_WA_BUSINESS_ID) +
        "/phone_numbers?fields=id,display_phone_number&limit=100",
    );
    if (
      !phones.data?.some(
        (p) =>
          p.id === env.REMINDER_WA_PHONE_ID &&
          num(p.display_phone_number) === num(intended),
      )
    )
      throw Error(
        "Phone ID membership in the template business account is unconfirmed",
      );
    for (const kind of ["product", "cart", "verification"]) {
      const name = template(kind);
      if (!name) throw Error("WhatsApp template missing");
      const list = await meta(
        encodeURIComponent(env.REMINDER_WA_BUSINESS_ID) +
          "/message_templates?name=" +
          encodeURIComponent(name) +
          "&fields=name,status,language,components",
      );
      const t = list.data?.find(
        (t) =>
          t.name === name &&
          t.status === "APPROVED" &&
          t.language === env.REMINDER_WA_LANGUAGE,
      );
      if (!t) throw Error("WhatsApp template approval or language unconfirmed");
      const body = t.components?.find((c) => c.type === "BODY")?.text || "";
      const positions = [
        ...new Set(Array.from(body.matchAll(/\{\{(.*?)\}\}/g), (m) => m[1])),
      ]
        .sort()
        .join(",");
      if (positions !== (kind === "product" ? "1,2" : "1"))
        throw Error("Approved template parameters do not match the reminder");
      if (
        kind !== "verification" &&
        !t.components.some((c) => /\bSTOP\b/i.test(c.text || ""))
      )
        throw Error("Shopping template needs a STOP instruction");
    }
    return { ready: true, sender: intended };
  } catch (e) {
    return {
      ready: false,
      reason:
        channel === "email"
          ? "Verified Gmail business sender unavailable"
          : e.message,
      sender: channel === "whatsapp" ? intended : undefined,
    };
  }
}
async function send({
  channel,
  to,
  kind,
  code,
  name,
  priceNote,
  url,
  unsubscribe,
  id,
}) {
  if (channel === "email") {
    const text =
      kind === "verification"
        ? "Your GymDrobe verification code is " +
          code +
          ". It expires in 10 minutes."
        : (kind === "cart"
            ? "You saved a few items in your GymDrobe cart. Pick up where you left off: " +
              url
            : "Still interested in " +
              name +
              (priceNote ? " (" + priceNote + ")" : "") +
              "? Check the available sizes and colours: " +
              url) +
          "\n\nGymDrobe\nStop shopping reminders: " +
          unsubscribe;
    return (
      await mail.sendEmail({
        to,
        reminderId: id,
        subject:
          kind === "verification"
            ? "Verify your GymDrobe contact"
            : "Your GymDrobe shopping reminder",
        text,
      })
    ).id;
  }
  const values =
    kind === "verification"
      ? [code]
      : kind === "cart"
        ? [url]
        : [
            priceNote && env.REMINDER_WA_PRICE_IN_PRODUCT === "approved"
              ? name + " (" + priceNote + ")"
              : name,
            url,
          ];
  const components = [
    {
      type: "body",
      parameters: values.map((text) => ({ type: "text", text })),
    },
  ];
  if (kind === "verification")
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: code }],
    });
  const data = await meta(
    encodeURIComponent(env.REMINDER_WA_PHONE_ID) + "/messages",
    {
      method: "POST",
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: num(to),
        type: "template",
        biz_opaque_callback_data: id,
        template: {
          name: template(kind),
          language: { code: env.REMINDER_WA_LANGUAGE },
          components,
        },
      }),
    },
  );
  if (!data.messages?.[0]?.id) throw Error("Provider acceptance unknown");
  return data.messages[0].id;
}
function signature(body, sig) {
  if (
    !Buffer.isBuffer(body) ||
    !env.REMINDER_WA_APP_SECRET ||
    !/^sha256=[0-9a-f]{64}$/.test(sig || "")
  )
    return false;
  return crypto.timingSafeEqual(
    Buffer.from(sig.slice(7), "hex"),
    crypto
      .createHmac("sha256", env.REMINDER_WA_APP_SECRET)
      .update(body)
      .digest(),
  );
}
function fingerprint(channel) {
  const settings =
    channel === "email"
      ? [env.EMAIL_FROM, env.GMAIL_CLIENT_ID]
      : [
          intended,
          env.REMINDER_WA_PHONE_ID,
          env.REMINDER_WA_BUSINESS_ID,
          env.REMINDER_WA_LANGUAGE,
          ...["cart", "product", "verification"].map(template),
        ];
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(settings))
    .digest("hex");
}
function tested(config, channel) {
  return Boolean(
    channel === "email"
      ? config.testedEmail && config.emailConfiguration === fingerprint(channel)
      : config.testedWhatsApp &&
          config.waConfiguration === fingerprint(channel),
  );
}
module.exports = { status, send, signature, intended, fingerprint, tested };
