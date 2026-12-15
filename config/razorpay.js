const Razorpay = require("razorpay");

let client = null;
let cachedKeyId = "";
let cachedKeySecret = "";
let rejectedCredentials = null;

const value = (input) => String(input || "").trim();

function getRazorpayMode(env = process.env) {
  return /^rzp_(test|live)_[A-Za-z0-9]+$/.exec(value(env.RAZORPAY_KEY_ID))?.[1] || "unverified";
}

function isRazorpayProduction(env = process.env) {
  const stage = value(env.GYMDROBE_ENV).toLowerCase();
  // The dedicated test host runs NODE_ENV=production. Its database, UI,
  // credentials and notifications are isolated by assertStagingIsolation.
  if (stage === "staging") return false;
  return stage === "production" ||
    value(env.NODE_ENV).toLowerCase() === "production" ||
    value(env.RENDER).toLowerCase() === "true" ||
    /^https?:\/\/(?:(?:www\.)?gymdrobe\.com|gym-store-xi\.vercel\.app)\.?(?:[/:]|$)/i.test(value(env.FRONTEND_URL));
}

function usableSecret(secret) {
  return secret.length > 0 &&
    !/^(?:(?:your|paste|replace|example)(?:[_ -]|$)|changeme$|password$|secret$|<|\$\{)/i.test(secret);
}

function hasRazorpayWebhookSecret(env = process.env) {
  const secret = value(env.RAZORPAY_WEBHOOK_SECRET);
  return usableSecret(secret) && secret !== value(env.RAZORPAY_KEY_SECRET);
}

function isRazorpayConfigured(env = process.env) {
  const secret = value(env.RAZORPAY_KEY_SECRET);
  const mode = getRazorpayMode(env);
  return mode === (isRazorpayProduction(env) ? "live" : "test") &&
    usableSecret(secret) && !/^rzp_(test|live)_/i.test(secret);
}

// A key prefix says nothing about the validity of its secret. A rejected
// credential pair pauses new checkout attempts while existing payment
// verification remains available. A new key or successful check clears it.
function recordRazorpayAuth(verified, env = process.env) {
  if (env !== process.env) return;
  rejectedCredentials = verified ? null : {
    id: value(env.RAZORPAY_KEY_ID),
    secret: value(env.RAZORPAY_KEY_SECRET),
    until: Date.now() + 60_000,
  };
}

function checkoutPaymentAvailable(env = process.env) {
  if (!isRazorpayConfigured(env)) return false;
  if (isRazorpayProduction(env) && !hasRazorpayWebhookSecret(env)) return false;
  return !(rejectedCredentials && rejectedCredentials.until > Date.now() &&
    rejectedCredentials.id === value(env.RAZORPAY_KEY_ID) &&
    rejectedCredentials.secret === value(env.RAZORPAY_KEY_SECRET));
}

function configurationError(message) {
  return Object.assign(new Error(message), {
    status: 503,
    code: "RAZORPAY_NOT_CONFIGURED",
    gymdrobe: true,
  });
}

function getCredentials({ forCheckout = false } = {}) {
  if (!(forCheckout ? checkoutPaymentAvailable() : isRazorpayConfigured())) {
    throw configurationError(
      "Online payment is temporarily unavailable. Please contact support.",
    );
  }

  return {
    keyId: value(process.env.RAZORPAY_KEY_ID),
    keySecret: value(process.env.RAZORPAY_KEY_SECRET),
  };
}

function paymentOrderError(error) {
  const providerStatus = Number(
    error?.statusCode ||
      error?.status ||
      0,
  );

  const providerCode = error?.error?.code;

  // Log diagnostic identifiers only.
  // Credentials and customer details are excluded.
  console.error(
    "Razorpay order creation failed:",
    {
      status: providerStatus || "unknown",
      code:
        typeof providerCode === "string" &&
        /^[A-Z0-9_]{1,80}$/.test(providerCode)
          ? providerCode
          : "UNKNOWN",
    },
  );

  if (
    providerStatus === 401 ||
    providerStatus === 403
  ) {
    recordRazorpayAuth(false);
    return Object.assign(
      new Error(
        "The payment service could not authenticate. Please contact support.",
      ),
      {
        status: 503,
        code: "RAZORPAY_AUTH_FAILED",
        gymdrobe: true,
      },
    );
  }

  if (providerStatus === 400) {
    return Object.assign(
      new Error(
        "The payment service rejected this order. Please contact support.",
      ),
      {
        status: 502,
        code: "RAZORPAY_ORDER_REJECTED",
        gymdrobe: true,
      },
    );
  }

  return Object.assign(
    new Error(
      "The payment service is temporarily unavailable. Please try again later.",
    ),
    {
      status: 503,
      code: "RAZORPAY_SERVICE_UNAVAILABLE",
      gymdrobe: true,
    },
  );
}

function getRazorpayClient() {
  const {
    keyId,
    keySecret,
  } = getCredentials();

  if (
    client &&
    cachedKeyId === keyId &&
    cachedKeySecret === keySecret
  ) {
    return client;
  }

  const nextClient = new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });

  const createOrder =
    nextClient.orders.create.bind(
      nextClient.orders,
    );

  nextClient.orders.create = async function (
    options,
  ) {
    try {
      return await createOrder(options);
    } catch (error) {
      throw paymentOrderError(error);
    }
  };

  client = nextClient;
  cachedKeyId = keyId;
  cachedKeySecret = keySecret;

  return client;
}

function getRazorpayKeyId(options) {
  return getCredentials(options).keyId;
}

module.exports = {
  getRazorpayClient,
  getRazorpayKeyId,
  getRazorpayMode,
  isRazorpayProduction,
  isRazorpayConfigured,
  hasRazorpayWebhookSecret,
  checkoutPaymentAvailable,
  recordRazorpayAuth,
};
