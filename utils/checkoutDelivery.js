"use strict";

// Optional carrier coverage for ordinary (non-kit) deliveries. An operator can
// supply a dated list of supported PINs and subsets supporting express / COD.
// Free-shipping exclusions and post office data do not determine serviceability.
let cache;
function lane(code, raw) {
  if (!raw) return null;
  try {
    if (cache?.raw !== raw) {
      const data = JSON.parse(raw);
      const pins = list => {
        if (!Array.isArray(list) || list.some(pin => typeof pin !== "string" || !/^[1-9]\d{5}$/.test(pin))) {
          throw Error("Invalid carrier coverage");
        }
        return new Set(list);
      };
      cache = {
        raw, expires: Date.parse(data.validUntil),
        standard: pins(data.standard),
        express: pins(data.express),
        cod: pins(data.cod),
      };
    }
    if (!(cache.expires > Date.now())) throw Error("Expired carrier coverage");
    return {
      standard: cache.standard.has(code),
      express: cache.express.has(code),
      cod: cache.cod.has(code),
      expires: cache.expires,
    };
  } catch {
    throw Object.assign(new Error("Delivery coverage could not be checked. Try again later."), {
      status: 503, code: "DELIVERY_COVERAGE_UNAVAILABLE", gymdrobe: true,
    });
  }
}

// Uses availability and timing recorded by the admin.
// This does not perform a live courier coverage check.

function checkoutDelivery(
  products,
  items,
  pincode,
  method = "standard",
  payment = "razorpay",
  coverage = process.env.CHECKOUT_CARRIER_COVERAGE,
) {
  const code =
    typeof pincode === "string"
      ? pincode.trim()
      : "";

  const validPincode =
    /^[1-9]\d{5}$/.test(code);

  const route = validPincode && lane(code, coverage);
  if (route && !route[method]) {
    const alternative = method === "standard" ? "express" : "standard";
    const message = route[alternative]
      ? `Choose ${alternative} delivery for this PIN code.`
      : "These items cannot be delivered to this PIN code. Choose another address.";
    throw Object.assign(new Error(message), {
      status: 409, code: "DELIVERY_UNAVAILABLE", gymdrobe: true,
    });
  }
  if (route && payment === "cod-partial" && !route.cod) {
    throw Object.assign(new Error("Online payment is required for this PIN code."), {
      status: 409, code: "PIN_PREPAID_REQUIRED", gymdrobe: true,
    });
  }

  const selected = items.map((item) =>
    products.find(
      (product) =>
        String(product._id || product.id) ===
        String(item.product || item.id),
    ),
  );

  const unavailable = selected.some(
    (product) =>
      !product ||
      product.delivery?.available === false,
  );

  const estimates = selected.map((product) => {
    const preparation = product?.fulfillment;
    const transit = product?.delivery;

    const values = [
      preparation?.preparationDaysMin,
      preparation?.preparationDaysMax,
      transit?.transitDaysMin,
      transit?.transitDaysMax,
    ];

    const validDays = values.every(
      (value) =>
        Number.isSafeInteger(value) &&
        value >= 0 &&
        value <= 365,
    );

    if (
      !validDays ||
      values[1] < values[0] ||
      values[3] < values[2]
    ) {
      return null;
    }

    return {
      minimum: values[0] + values[2],
      maximum: values[1] + values[3],
    };
  });

  const estimatedDays =
    estimates.length &&
    estimates.every(Boolean)
      ? {
          minimum: Math.max(
            ...estimates.map(
              (row) => row.minimum,
            ),
          ),

          maximum: Math.max(
            ...estimates.map(
              (row) => row.maximum,
            ),
          ),
        }
      : null;

  return {
    ready:
      validPincode &&
      !unavailable,

    pincode: code,

    available: !unavailable,

    courierCoverageConfirmed: Boolean(route),
    ...(route ? { methods: {standard: route.standard, express: route.express}, codAvailable: route.cod } : {}),

    estimatedDays,

    validUntil: new Date(
      Math.min(Date.now() + 10 * 60000, route?.expires ?? Infinity),
    ).toISOString(),

    notice: unavailable
      ? "A selected product is unavailable for delivery."
      : route ? "Covered by the current carrier service list."
        : "Based on product delivery settings. Live courier coverage is unconfirmed.",
  };
}

module.exports = {
  checkoutDelivery,
};