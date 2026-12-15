"use strict";
const topics = ["orders", "payments", "delivery", "returns", "stock", "offers", "cart"];
const bools = [...topics, "push", "founder"];
const languages = ["en", "hi", "ml"];
const defaults = {
  founder: false, orders: false, payments: false, delivery: false, returns: false,
  stock: false, offers: false, cart: false, push: false, language: "en", quietStart: 22, quietEnd: 8,
};
const invalid = (message = "Check your notification settings.", status = 400) =>
  Object.assign(new Error(message), { publicStatus: status });
function view(p) {
  const result = { ...defaults, decided: !!p?.decidedAt };
  for (const key of Object.keys(defaults)) result[key] = p?.[key] ?? defaults[key];
  return result;
}
function patch(body, old, now, canPush) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !Object.keys(body).length)
    throw invalid();
  const update = { since: {...old?.since}, decidedAt: now };
  for (const [key, value] of Object.entries(body)) {
    if (key === "decided" && value === true) continue;
    if (bools.includes(key)) {
      if (typeof value !== "boolean") throw invalid();
      if (key === "push" && value && !canPush) throw invalid("Push is unavailable.", 409);
      if (value && !old?.[key]) update.since[key] = now;
      if (!value) delete update.since[key];
    } else if (key === "language") {
      if (!languages.includes(value)) throw invalid();
    } else if (key === "quietStart" || key === "quietEnd") {
      if (!Number.isInteger(value) || value < 0 || value > 23) throw invalid();
    } else throw invalid();
    update[key] = value;
  }
  return update;
}
function allowed(p, key, at) {
  return !!(p?.[key] === true && p.since?.[key] && +new Date(p.since[key]) <= +at);
}
// IST has no daylight savings. Wake at the end of quiet hours.
function nextSend(p, now) {
  const {quietStart: from, quietEnd: to} = view(p);
  const local = new Date(+now + 330 * 60000);
  const hour = local.getUTCHours();
  if (from === to || !(from < to ? hour >= from && hour < to : hour >= from || hour < to)) return now;
  local.setUTCHours(hour < to ? to : to + 24, 0, 0, 0);
  return new Date(+local - 330 * 60000);
}
const copy = {
  founder: ["Founder inbox", "संस्थापक इनबॉक्स", "സ്ഥാപകന്റെ ഇൻബോക്സ്"],
  business: ["Open Operations to read your latest updates.", "नई जानकारी के लिए ऑपरेशन्स खोलें।", "പുതിയ വിവരങ്ങൾക്ക് ഓപ്പറേഷൻസ് തുറക്കുക."],
  orders: ["Order update", "ऑर्डर अपडेट", "ഓർഡർ വിവരം"],
  payments: ["Payment update", "भुगतान अपडेट", "പണമടച്ച വിവരം"],
  delivery: ["Delivery update", "डिलीवरी अपडेट", "ഡെലിവറി വിവരം"],
  returns: ["Return or exchange", "वापसी या बदलाव", "തിരികെ നൽകൽ അല്ലെങ്കിൽ മാറ്റം"],
  offers: ["Price alert", "कीमत की सूचना", "വില വിവരം"],
  stock: ["Stock alert", "स्टॉक की सूचना", "സ്റ്റോക്ക് വിവരം"],
  cart: ["Your bag", "आपका बैग", "നിങ്ങളുടെ ബാഗ്"],
  confirmed: ["Your order is confirmed.", "आपके ऑर्डर की पुष्टि हो गई।", "നിങ്ങളുടെ ഓർഡർ സ്ഥിരീകരിച്ചു."],
  processing: ["Your order is being prepared.", "आपका ऑर्डर तैयार हो रहा है।", "നിങ്ങളുടെ ഓർഡർ തയ്യാറാക്കുന്നു."],
  paid: ["Payment received.", "भुगतान मिल गया।", "പണം ലഭിച്ചു."],
  advance: ["Your COD advance was received.", "COD की अग्रिम राशि मिल गई।", "COD മുൻകൂർ തുക ലഭിച്ചു."],
  failed: ["Payment failed. Check your order before retrying.", "भुगतान विफल रहा। फिर से भुगतान से पहले ऑर्डर देखें।", "പണമടയ്ക്കാനായില്ല. വീണ്ടും ശ്രമിക്കുന്നതിന് മുമ്പ് ഓർഡർ പരിശോധിക്കുക."],
  cancelled: ["Your order was cancelled.", "आपका ऑर्डर रद्द हो गया।", "ഓർഡർ റദ്ദാക്കി."],
  shipped: ["Your order has shipped.", "आपका ऑर्डर भेज दिया गया।", "ഓർഡർ അയച്ചു."],
  "out-for-delivery": ["Your order is out for delivery.", "आपका ऑर्डर डिलीवरी के लिए निकला है।", "ഓർഡർ വിതരണത്തിനായി പുറപ്പെട്ടു."],
  delivered: ["Your order was delivered.", "आपका ऑर्डर पहुँच गया।", "ഓർഡർ എത്തിച്ചു."],
  delayed: ["Your delivery is delayed. Check tracking for updates.", "डिलीवरी में देरी है। ट्रैकिंग देखें।", "ഡെലിവറി വൈകുന്നു. ട്രാക്കിങ് പരിശോധിക്കുക."],
  "delivery-attempt-failed": ["The courier couldn’t deliver your order. Check tracking.", "डिलीवरी नहीं हो सकी। ट्रैकिंग देखें।", "ഡെലിവറി നടന്നില്ല. ട്രാക്കിങ് പരിശോധിക്കുക."],
  requested: ["We received your request.", "अनुरोध मिल गया।", "അപേക്ഷ ലഭിച്ചു."],
  approved: ["Your request was approved.", "अनुरोध मंज़ूर हो गया।", "അപേക്ഷ അംഗീകരിച്ചു."],
  rejected: ["Your request was declined. Check the order for details.", "अनुरोध अस्वीकार हुआ। ऑर्डर में विवरण देखें।", "അപേക്ഷ നിരസിച്ചു. ഓർഡർ പരിശോധിക്കുക."],
  completed: ["Your request is complete.", "अनुरोध पूरा हो गया।", "അപേക്ഷ പൂർത്തിയായി."],
  pendingRefund: ["Your refund is pending.", "रिफंड लंबित है।", "റീഫണ്ട് നടപടിയിലാണ്."],
  refunded: ["Your refund was processed.", "रिफंड की प्रक्रिया पूरी हुई।", "റീഫണ്ട് നടപടികൾ പൂർത്തിയായി."],
  partialRefund: ["A partial refund was processed.", "आंशिक रिफंड की प्रक्रिया पूरी हुई।", "ഭാഗിക റീഫണ്ട് നടപടികൾ പൂർത്തിയായി."],
  restocked: ["An item you follow is back. Check available sizes.", "आपका पसंदीदा सामान फिर उपलब्ध है। साइज़ देखें।", "നിങ്ങൾ തിരഞ്ഞെടുത്ത ഉൽപ്പന്നം വീണ്ടും ലഭ്യമാണ്. സൈസ് നോക്കുക."],
  reduced: ["A price you follow dropped. Check current options.", "कीमत कम हुई है। मौजूदा विकल्प देखें।", "വില കുറഞ്ഞു. ലഭ്യമായവ നോക്കുക."],
  reminder: ["Ready to revisit your bag?", "अपना बैग फिर देखना चाहेंगे?", "ബാഗ് വീണ്ടും നോക്കണോ?"],
  private: ["You have a new update.", "आपके लिए एक नई सूचना है।", "നിങ്ങൾക്ക് പുതിയൊരു അറിയിപ്പുണ്ട്."],
};
function translate(code, lang) {
  return copy[code]?.[languages.indexOf(lang)] || copy[code]?.[0] || copy.private[0];
}
function publicMessage(m, lang) {
  return { id: String(m._id), topic: m.topic, title: translate(m.topic, lang),
    body: translate(m.code, lang), url: m.url, read: !!m.read, createdAt: m.createdAt };
}
function orderEvents(o) {
  if (o.metadata?.demo !== false || !!o.user === !!o.guestSession) return [];
  const events = [];
  const owner = o.user ? "u:" + o.user : "g:" + o.guestSession;
  const emit = (topic, code, at, key = "") => events.push({
    owner, topic, code, url: "/orders/" + o._id,
    at: at || o.updatedAt, key: [owner, o._id, topic, code, key].join(":"),
  });
  const p = o.payment || {};
  if (["confirmed", "processing", "cancelled"].includes(o.status))
    emit("orders", o.status, o.status === "confirmed" ? o.createdAt :
      o.status === "cancelled" ? o.cancellation?.cancelledAt : null);
  if (p.status === "paid" && (p.verifiedAt || p.paidAt || p.balanceCollectedAt))
    emit("payments", "paid", p.balanceCollectedAt || p.verifiedAt || p.paidAt);
  if (p.status === "partially-paid" && p.method === "cod-partial" && p.advancePaidAt)
    emit("payments", "advance", p.advancePaidAt);
  if (p.status === "failed" && o.status === "payment-pending") emit("payments", "failed", p.failedAt);
  if (o.refund?.status === "refunded" || p.status === "refunded")
    emit("payments", "refunded", o.refund?.refundedAt);
  else if (p.status === "partially-refunded") emit("payments", "partialRefund", o.refund?.refundedAt);
  else if (o.refund?.status === "pending") emit("payments", "pendingRefund", o.refund.requestedAt);
  const ret = o.returnRequest;
  if (["requested", "approved", "rejected", "completed"].includes(ret?.status))
    emit("returns", ret.status, ret[ret.status + "At"], ret.id);
  const exception = o.tracking?.exception;
  if (["shipped", "out-for-delivery", "delivered"].includes(o.status)) {
    if (o.status !== "delivered" && ["delayed", "delivery-attempt-failed"].includes(exception?.type))
      emit("delivery", exception.type, exception.updatedAt);
    else emit("delivery", o.status, o.status === "delivered" ? o.delivery?.deliveredAt : null);
  }
  return events;
}
module.exports = { topics, invalid, view, patch, allowed, nextSend, publicMessage, orderEvents, translate };
