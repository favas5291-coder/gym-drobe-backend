"use strict";

const { returnPolicyIssue } = require("./returnPolicy");

// Match the issue independently of the requested reply language. Customers
// often use English product names and local-language descriptions together.
const safety =
  /\b(allerg\w*|pregnan\w*|medical|dosage|side effects?|medication|supplements?|creatine|whey|pre.workout|breastfeed\w*|health|injury)\b|एलर्जी|दवा|गर्भ|खुराक|चोट|सप्लीमेंट|सेहत|സപ്ലിമെന്റ്|അലർജി|മരുന്ന്|ഗർഭ|ആരോഗ്യ|പരിക്ക്/i;
const dispute =
  /\b(chargeback|unauthori[sz]ed|fraud|scam|disput\w*|unrecogni[sz]ed|unclear|legal|police|lawyer|consumer court|double charge|paid twice|charged twice|deducted twice|unauthorised debit|damag\w*|incorrect|wrong|broken|faulty|missing|never arrived|not received|not delivered|didn.t arrive|defect\w*|stolen|unresolved|still waiting|no response|complaint|escalate|not resolved|did not help|not fixed|not solved|still not|no reply|still unresolved|human support|speak to someone|speak to a human|overcharged|unauthorised payment|charged again|payment failed)\b|दो बार|दोबारा कट|बिना अनुमति|धोख|अनधिकृत|शिकायत|समाधान नहीं|हल नहीं|जवाब नहीं|मदद नहीं|पैसे फिर|खराब|टूट|फटा|नुकसान|गलत|गायब|नहीं मिल|नहीं आय|രണ്ടു തവണ|രണ്ടുതവണ|രണ്ട് തവണ|അനുമതിയില്ല|തട്ടിപ്പ്|പരാതി|പരിഹാരമായില്ല|പരിഹരിച്ചില്ല|പരിഹരിച്ചിട്ടില്ല|സഹായിച്ചില്ല|മറുപടി ഇല്ല|മറുപടിയില്ല|കേടു|കേടാ|പൊട്ടി|തെറ്റായ|കാണാനില്ല|ലഭിച്ചില്ല|കിട്ടിയില്ല|കിട്ടിയിട്ടില്ല/i;
const cancel = /cancel|रद्द|कैंसिल|कैंसल|റദ്ദ|ക്യാൻസൽ|കാൻസൽ/i;
const refund = /refund|money back|रिफंड|रिफ़ंड|पैसे वापस|റീഫണ്ട്|പണം തിരികെ/i;
const payment =
  /payment|paid|debit|charged|razorpay|deducted|भुगतान|पेमेंट|पैसे कट|पैसा कट|പേയ്മെന്റ്|പണം|പണമട|പേയ്‌മെന്റ്/i;
const exchange = /exchange|बदल|एक्सचेंज|മാറ്റി|മാറ്റണം|എക്സ്ചേഞ്ച്/i;
const returns = /return|pickup|रिटर्न|वापस|റിട്ടേൺ|തിരിച്ചയ|തിരികെ/i;
const comparison = /compar(e|ison)|तुलना|मिलाएँ|താരതമ്യം/i;
const shipping =
  /where|parcel|delivery|deliver|courier|track|shipping|dispatch|shipment|status|arrive|ट्रैक|ऑर्डर कहाँ|डिलीवरी|कब आए|कब मिल|स्थिति|എവിടെ|എത്തും|ട്രാക്ക്|ഡെലിവറി|സ്ഥിതി/i;

function priority(text) {
  const normalized = text.normalize("NFC");
  return safety.test(normalized) || dispute.test(normalized);
}

// Only translate known state values. Preserve the server's exact state for
// any unmapped carriers instead of inferring a delivery or payment outcome.
const states = {
  "payment-pending": ["भुगतान लंबित", "പേയ്മെന്റ് കാത്തിരിക്കുന്നു"],
  "partially-paid": ["आंशिक भुगतान हुआ", "ഭാഗികമായി അടച്ചു"],
  "partially-refunded": ["आंशिक रिफ़ंड हुआ", "ഭാഗികമായി പണം തിരികെ നൽകി"],
  "out-for-delivery": ["डिलीवरी के लिए रवाना", "ഡെലിവറിക്ക് പുറപ്പെട്ടു"],
  "in-transit": ["रास्ते में", "വഴിയിൽ"],
  pending: ["लंबित", "തീരുമാനമായിട്ടില്ല"],
  paid: ["भुगतान हुआ", "അടച്ചു"],
  refunded: ["रिफ़ंड हुआ", "പണം തിരികെ നൽകി"],
  failed: ["विफल", "പരാജയപ്പെട്ടു"],
  confirmed: ["पुष्टि हुई", "സ്ഥിരീകരിച്ചു"],
  processing: ["प्रक्रिया में", "നടപടികൾ പുരോഗമിക്കുന്നു"],
  shipped: ["भेजा गया", "അയച്ചു"],
  delivered: ["डिलीवर हुआ", "വിതരണം ചെയ്തു"],
  cancelled: ["रद्द", "റദ്ദാക്കി"],
  requested: ["अनुरोध दर्ज", "അപേക്ഷ ലഭിച്ചു"],
  approved: ["स्वीकृत", "അംഗീകരിച്ചു"],
  rejected: ["अस्वीकृत", "നിരസിച്ചു"],
  completed: ["पूरा हुआ", "പൂർത്തിയായി"],
};

function answer({
  subject = "",
  category,
  message = "",
  order,
  product,
  purchasing = false,
  language,
}) {
  const text = (subject + " " + message).normalize("NFC");
  const lang = ["en", "hi", "ml"].includes(language)
    ? language
    : /\p{Script=Malayalam}/u.test(text)
      ? "ml"
      : /\p{Script=Devanagari}/u.test(text)
        ? "hi"
        : "en";
  const say = (en, hi, ml) => (lang === "hi" ? hi : lang === "ml" ? ml : en);
  function state(value) {
    if (!value) return say("unconfirmed", "अपुष्ट", "സ്ഥിരീകരിച്ചിട്ടില്ല");
    const raw = String(value).replace(/-/g, " ");
    return Object.hasOwn(states, value) ? say(raw, ...states[value]) : raw;
  }
  const review = say(
    "A support specialist needs to review this request.",
    "इस अनुरोध की जाँच हमारी सहायता टीम करेगी।",
    "ഞങ്ങളുടെ സഹായ സംഘം ഈ അപേക്ഷ പരിശോധിക്കും.",
  );
  const manual = (reply) => ({ priority: "review", reply: reply + " " + review });
  if (safety.test(text))
    return manual(
      say(
        "Please check product safety with a qualified healthcare professional.",
        "उत्पाद आपके लिए सुरक्षित है या नहीं, यह जानने के लिए योग्य डॉक्टर से सलाह लें।",
        "ഉൽപ്പന്നം നിങ്ങൾക്ക് സുരക്ഷിതമാണോ എന്ന് ഡോക്ടറോട് ചോദിക്കുക.",
      ),
    );
  if (dispute.test(text))
    return manual(
      say(
        "Keep any receipts or photos of the problem. Never share passwords or payment codes.",
        "समस्या से जुड़ी रसीदें या तस्वीरें सँभाल कर रखें। पासवर्ड, OTP या UPI PIN साझा न करें।",
        "രസീതുകളും പ്രശ്നം കാണിക്കുന്ന ചിത്രങ്ങളും സൂക്ഷിക്കുക. പാസ്‌വേഡ്, OTP, UPI PIN എന്നിവ പങ്കിടരുത്.",
      ),
    );
  if (!order && (refund.test(text) || payment.test(text) || category === "Payment question"))
    return manual(
      say(
        "Please add your GymDrobe order number if available. If money was deducted, do not pay again.",
        "अगर आपके पास ऑर्डर नंबर है, तो वह भेजें। पैसे कट गए हैं तो दोबारा भुगतान न करें।",
        "ഓർഡർ നമ്പർ ലഭിച്ചിട്ടുണ്ടെങ്കിൽ അറിയിക്കുക. പണം പോയിട്ടുണ്ടെങ്കിൽ വീണ്ടും അടയ്ക്കരുത്.",
      ),
    );
  if (order?.refund?.status === "manual-required" || (cancel.test(text) && purchasing))
    return manual(
      say(
        "We need to check fulfilment and payment records. This message does not change your order.",
        "हमें शिपिंग और भुगतान की जाँच करनी होगी। इस संदेश से ऑर्डर में कोई बदलाव नहीं हुआ है।",
        "ഡെലിവറിയും പേയ്മെന്റും പരിശോധിക്കേണ്ടതുണ്ട്. ഈ സന്ദേശം നിങ്ങളുടെ ഓർഡറിൽ മാറ്റം വരുത്തില്ല.",
      ),
    );
  if (cancel.test(text)) {
    if (order?.status === "cancelled")
      return {
        reply: say(
          "Cancellation is recorded. Check Payment details on your order for any refund updates.",
          "ऑर्डर रद्द हो चुका है। रिफ़ंड की जानकारी के लिए Payment details देखें।",
          "ഓർഡർ റദ്ദാക്കിയിട്ടുണ്ട്. റീഫണ്ട് വിവരങ്ങൾക്ക് Payment details നോക്കുക.",
        ),
      };
    if (order && !["confirmed", "processing"].includes(order.status))
      return manual(
        say(
          "Online cancellation is unavailable at this stage.",
          "इस समय ऑर्डर ऑनलाइन रद्द नहीं कर सकते।",
          "ഈ ഘട്ടത്തിൽ ഓൺലൈനായി റദ്ദാക്കാൻ കഴിയില്ല.",
        ),
      );
    return {
      reply: say(
        "Open My orders, select the order and choose Cancel order if available. Sending a message does not cancel the order.",
        "My orders में अपना ऑर्डर खोलें। Cancel order विकल्प उपलब्ध हो तो उसे चुनें। केवल संदेश भेजने से ऑर्डर रद्द नहीं होता।",
        "My orders തുറന്ന് ഓർഡർ തിരഞ്ഞെടുക്കുക. Cancel order ലഭ്യമെങ്കിൽ ഉപയോഗിക്കുക. ഈ സന്ദേശം അയച്ചാൽ മാത്രം ഓർഡർ റദ്ദാകില്ല.",
      ),
    };
  }
  if (order && refund.test(text)) {
    const status = order.refund?.status;
    if (!status || ["not-requested", "not-applicable"].includes(status))
      return manual(
        say(
          "No refund is recorded on this order.",
          "इस ऑर्डर पर रिफ़ंड दर्ज नहीं है।",
          "ഈ ഓർഡറിൽ റീഫണ്ട് രേഖപ്പെടുത്തിയിട്ടില്ല.",
        ),
      );
    return manual(
      say(
        "Your recorded refund status is " + state(status) + ". Check Payment details for updates.",
        "रिफ़ंड की दर्ज स्थिति " + state(status) + " है। अपडेट के लिए Payment details देखें।",
        "റീഫണ്ട് നില " + state(status) + " ആണ്. പുതിയ വിവരങ്ങൾക്ക് Payment details നോക്കുക.",
      ),
    );
  }
  if (
    order &&
    category !== "Return or exchange" &&
    (payment.test(text) || category === "Payment question")
  ) {
    const paid = state(order.payment?.status);
    return manual(
      say(
        "Your order shows payment as " + paid + ". If money was deducted, do not pay again.",
        "भुगतान की दर्ज स्थिति " + paid + " है। पैसे कट गए हैं तो दोबारा भुगतान न करें।",
        "രേഖപ്പെടുത്തിയ പേയ്മെന്റ് നില " + paid + " ആണ്. പണം പോയിട്ടുണ്ടെങ്കിൽ വീണ്ടും അടയ്ക്കരുത്.",
      ),
    );
  }
  if (returns.test(text) || exchange.test(text) || category === "Return or exchange") {
    if (order?.returnRequest?.status && order.returnRequest.status !== "not-requested") {
      const status = state(order.returnRequest.status);
      return {
        reply: say(
          "Your " +
            state(order.returnRequest.type) +
            " request is " +
            status +
            ". Check your order for updates. Pickup requires separate confirmation.",
          "आपके अनुरोध की स्थिति " + status + " है। पिकअप की पुष्टि अलग से होती है। ऑर्डर में अपडेट देखें।",
          "അപേക്ഷയുടെ നില " + status + " ആണ്. പിക്കപ്പ് പ്രത്യേകം സ്ഥിരീകരിക്കണം. വിവരങ്ങൾ ഓർഡറിൽ നോക്കുക.",
        ),
      };
    }
    if (order?.status === "delivered" && order.delivery?.deliveredAt) {
      const type = exchange.test(text) ? "exchange" : "return";
      const count = order.items.filter(
        (item) => !returnPolicyIssue(item, type, +new Date(order.delivery.deliveredAt)),
      ).length;
      if (!count)
        return manual(
          say(
            "We need to check the " + type + " window and your purchased terms.",
            "हमें समय सीमा और खरीद के समय लागू शर्तों की जाँच करनी होगी।",
            "സമയപരിധിയും വാങ്ങിയപ്പോഴുള്ള നിബന്ധനകളും പരിശോധിക്കണം.",
          ),
        );
      return {
        reply: say(
          "The saved " +
            type +
            " policy allows a request for " +
            count +
            " of " +
            order.items.length +
            " order items. Open your order to apply. Approval and pickup are separate steps.",
          "इस ऑर्डर में " +
            count +
            " उत्पादों के लिए " +
            type +
            " का अनुरोध कर सकते हैं। ऑर्डर खोलकर आवेदन करें। मंज़ूरी और पिकअप की पुष्टि अलग से होती है।",
          "ഈ ഓർഡറിലെ " +
            count +
            " ഉൽപ്പന്നങ്ങൾക്ക് " +
            type +
            " അപേക്ഷ നൽകാം. ഓർഡർ തുറന്ന് അപേക്ഷിക്കുക. അംഗീകാരവും പിക്കപ്പും പ്രത്യേകം സ്ഥിരീകരിക്കണം.",
        ),
      };
    }
    return {
      reply: say(
        "Open a delivered order in My orders to see return and exchange options. Select eligible items and the reason, then submit your request for review.",
        "My orders में डिलीवर हुआ ऑर्डर खोलें। उपलब्ध रिटर्न या एक्सचेंज विकल्प, उत्पाद और कारण चुनकर अनुरोध भेजें।",
        "My orders തുറന്ന് ലഭിച്ച ഓർഡർ തിരഞ്ഞെടുക്കുക. റിട്ടേൺ അല്ലെങ്കിൽ എക്സ്ചേഞ്ച് ലഭ്യമെങ്കിൽ ഉൽപ്പന്നവും കാരണവും തിരഞ്ഞെടുത്ത് അപേക്ഷിക്കുക.",
      ),
    };
  }
  if (order && (shipping.test(text) || category === "Delivery")) {
    const parcels = [...(order.directShipments || []), ...(order.supplierShipments || [])];
    const status =
      say("Order status is ", "ऑर्डर की दर्ज स्थिति है ", "ഓർഡറിന്റെ നിലവിലെ സ്ഥിതി ") +
      state(order.status) +
      ". ";
    const exception = parcels.some((s) =>
      ["delayed", "attempt-failed", "delivery-failed", "returned-to-origin"].includes(s.status),
    );
    if (exception || (order.tracking?.exception?.type && order.tracking.exception.type !== "none"))
      return manual(
        status +
          say(
            "There is a delivery notice. Open Track order to check the details.",
            "डिलीवरी से जुड़ी सूचना है। अधिक जानकारी के लिए Track order खोलें।",
            "ഡെലിവറി സംബന്ധിച്ച അറിയിപ്പുണ്ട്. വിവരങ്ങൾക്ക് Track order തുറക്കുക.",
          ),
      );
    const eta =
      parcels.length === 1
        ? parcels[0].expectedDelivery
        : !parcels.length
          ? order.tracking?.estimatedDelivery
          : null;
    const estimate =
      eta && new Date(eta) > Date.now() && !["cancelled", "delivered"].includes(order.status)
        ? say(
            "Recorded delivery estimate is ",
            "डिलीवरी की अनुमानित तारीख ",
            "പ്രതീക്ഷിക്കുന്ന ഡെലിവറി തീയതി ",
          ) +
          new Date(eta).toLocaleDateString(lang + "-IN", {
            day: "numeric",
            month: "long",
            year: "numeric",
            timeZone: "Asia/Kolkata",
          }) +
          ". "
        : "";
    const updates = parcels.length
      ? say("Shipment updates include ", "पार्सल की स्थिति ", "പാർസൽ നില ") +
        [...new Set(parcels.map((s) => state(s.status)))].join(", ") +
        ". "
      : "";
    return {
      reply:
        status +
        estimate +
        updates +
        say(
          "Open Track order under My orders for courier details.",
          "कूरियर की जानकारी के लिए My orders में Track order खोलें।",
          "കൊറിയർ വിവരങ്ങൾക്ക് My orders തുറന്ന് Track order തിരഞ്ഞെടുക്കുക.",
        ),
    };
  }
  if (comparison.test(text))
    return {
      reply: say(
        "Choose Compare product on each product page, then open Compare to see listed details side by side. Check the exact colour and size before checkout.",
        "हर उत्पाद के पेज पर Compare product चुनें। फिर Compare खोलकर जानकारी की तुलना करें। ऑर्डर से पहले रंग और साइज़ जाँचें।",
        "ഓരോ ഉൽപ്പന്നത്തിന്റെയും പേജിൽ Compare product തിരഞ്ഞെടുക്കുക. Compare തുറന്ന് വിവരങ്ങൾ താരതമ്യം ചെയ്യാം. വാങ്ങുന്നതിന് മുമ്പ് നിറവും സൈസും നോക്കുക.",
      ),
    };
  if (product) {
    const options = (key, label) =>
      product[key]?.length ? label + " " + product[key].slice(0, 10).join(", ") + ". " : "";
    const status = product.catalogueOnly
      ? say(
          "Ordering is currently unavailable. ",
          "अभी ऑर्डर नहीं कर सकते। ",
          "ഇപ്പോൾ ഓർഡർ ചെയ്യാനാവില്ല. ",
        )
      : product.stockStatus === "out-of-stock"
        ? say(
            "The listing currently shows out of stock. ",
            "स्टॉक उपलब्ध नहीं है। ",
            "നിലവിൽ സ്റ്റോക്കില്ല. ",
          )
        : "";
    const material =
      product.material && typeof product.material === "string"
        ? say("Listed material is ", "सामग्री ", "മെറ്റീരിയൽ ") + product.material + ". "
        : "";
    return {
      reply:
        status +
        material +
        options("sizes", say("Listed sizes include", "साइज़", "സൈസുകൾ")) +
        options("colors", say("Listed colours include", "रंग", "നിറങ്ങൾ")) +
        say(
          "Check the size guide if available. Select your exact colour and size on the product page to verify availability.",
          "उत्पाद के पेज पर उपलब्ध साइज़ गाइड देखें। स्टॉक जाँचने के लिए रंग और साइज़ चुनें।",
          "ലഭ്യമെങ്കിൽ സൈസ് ഗൈഡ് നോക്കുക. സ്റ്റോക്ക് പരിശോധിക്കാൻ ഉൽപ്പന്നത്തിന്റെ പേജിൽ നിറവും സൈസും തിരഞ്ഞെടുക്കുക.",
        ),
    };
  }
  return {
    reply: say(
      "Your message is in the support inbox. For help with a specific order, add its number. Never share passwords or payment codes.",
      "आपका संदेश मिल गया है। ऑर्डर से जुड़ी मदद के लिए उसका नंबर भेजें। पासवर्ड या भुगतान कोड साझा न करें।",
      "സന്ദേശം ലഭിച്ചു. ഓർഡർ സംബന്ധിച്ച സഹായത്തിന് ഓർഡർ നമ്പർ നൽകുക. പാസ്‌വേഡോ പേയ്മെന്റ് കോഡുകളോ പങ്കിടരുത്.",
    ),
  };
}

// Read inside the same account scope used by the existing ticket endpoint.
async function assistance(input, order) {
  const { isObjectIdOrHexString } = require("mongoose");
  const { visible } = require("./partner/storeVisibility");
  let product;
  if (input.productId && isObjectIdOrHexString(input.productId)) {
    product = await require("../models/Product")
      .findOne({
        _id: input.productId,
        ...visible,
      })
      .select("sizes colors material catalogueOnly stockStatus")
      .lean();
  }
  const purchasing =
    order &&
    cancel.test((input.subject + " " + input.message).normalize("NFC")) &&
    (await hasPurchase(order));
  return answer({ ...input, order, product, purchasing });
}

async function hasPurchase(order, session = null) {
  if (order.directShipments?.length) return true;
  const line = await require("../models/ManualFulfilment")
    .Line.exists({
      order: order._id,
      purchasedAt: { $ne: null },
    })
    .session(session);
  if (line) return true;
  return Boolean(
    await require("../models/Purchasing")
      .Attempt.exists({
        order: order._id,
        status: { $in: ["submitted", "uncertain", "purchased"] },
      })
      .session(session),
  );
}

module.exports = { answer, assistance, priority, hasPurchase };
