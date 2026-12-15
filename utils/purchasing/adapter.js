"use strict";
const { createHash, randomUUID } = require("node:crypto");
const dns = require("node:dns").promises;
const https = require("node:https");
const { isIP } = require("node:net");
const { secureUrl } = require("../partner/access");
const { publicAddress } = require("../productSource");

const liveEnabled = () => process.env.GYMDROBE_LIVE_PURCHASING === "yes";
const unavailable = () => Error("Supplier request could not be verified.");
const identifier = (value) =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

// No catalogue metadata, admin form, or customer order can define a payment host.
// Pin the authenticated supplier account, not the rotating bearer credential.
function configuration(connection) {
  try {
    const id = String(connection._id);
    const map = JSON.parse(process.env.GYMDROBE_PURCHASE_ADAPTERS || "{}");
    if (!Object.hasOwn(map, id) || !identifier(id) || !connection.supplier)
      return null;
    const { supplier, origin, endpoint, account, token } = map[id];
    if (
      supplier !== String(connection.supplier) ||
      origin !== connection.origin ||
      new URL(secureUrl(origin)).origin !== origin ||
      typeof endpoint !== "string" ||
      typeof token !== "string" ||
      !/^[a-zA-Z0-9._~+/=-]{16,4096}$/.test(token) ||
      !identifier(account)
    )
      return null;
    const url = new URL(secureUrl(endpoint));
    const base = url.href.replace(/\/$/, "");
    if (
      isIP(url.hostname) ||
      url.hostname.endsWith(".") ||
      !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/.test(url.pathname) ||
      url.search ||
      url.hash ||
      base !== endpoint.replace(/\/$/, "")
    )
      return null;
    const key = createHash("sha256")
      .update(JSON.stringify([id, supplier, origin, base, account]))
      .digest("hex");
    return { key, origin, account, base, token, pollTracking: map[id].pollTracking === true };
  } catch {
    return null;
  }
}

// Product readers allow redirects and only handle 200. Orders require a
// dedicated idempotency header, zero redirects and bounded JSON receipts.
async function request(config, path, payload, reference, beforeSend) {
  try {
    const url = new URL(config.base + path);
    const body = payload === undefined ? null : JSON.stringify(payload);
    if (body && Buffer.byteLength(body) > 65536) throw unavailable();
    const signal = AbortSignal.timeout(10000);
    const records = await Promise.race([
      dns.lookup(url.hostname, { family: 4, all: true }),
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(unavailable()), {
          once: true,
        }),
      ),
    ]);
    if (!records.length || !records.every((r) => publicAddress(r.address)))
      throw unavailable();
    if (beforeSend && !(await beforeSend())) throw unavailable();
    signal.throwIfAborted();
    if (body && !liveEnabled()) throw unavailable();
    const response = await new Promise((resolve, reject) => {
      const req = https.request(
        url,
        {
          method: body ? "POST" : "GET",
          signal,
          agent: false,
          family: 4,
          rejectUnauthorized: true,
          lookup: (_host, opts, cb) =>
            opts.all ? cb(null, [records[0]]) : cb(null, records[0].address, 4),
          headers: {
            Accept: "application/json",
            "User-Agent": "GymDrobePurchasing/1.0",
            "Cache-Control": "no-store",
            Authorization: "Bearer " + config.token,
            "X-Partner-Account": config.account,
            ...(body
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(body),
                }
              : {}),
            ...(reference ? { "Idempotency-Key": reference } : {}),
          },
        },
        resolve,
      );
      req.on("error", reject);
      req.end(body);
    });
    const type = String(response.headers["content-type"] || "").split(";")[0];
    if (
      ![200, 201].includes(response.statusCode) ||
      type.trim().toLowerCase() !== "application/json"
    ) {
      response.destroy();
      throw unavailable();
    }
    const parts = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 65536) throw unavailable();
      parts.push(chunk);
    }
    const parsed = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw unavailable();
    return parsed;
  } catch {
    // Do not propagate network errors, credentials, supplier text, or PII.
    throw unavailable();
  }
}

function adapter(connection) {
  const config = configuration(connection);
  if (!config) return null;
  return {
    key: config.key,
    async test() {
      const nonce = randomUUID();
      const capabilities = await request(
        config,
        "/capabilities?nonce=" + nonce,
      );
      return (
        capabilities.nonce === nonce &&
        capabilities.account === config.account &&
        capabilities.catalogueOrigin === config.origin &&
        capabilities.currency === "INR" &&
        capabilities.authorizedBusinessOrders === true &&
        capabilities.directShipping === true &&
        capabilities.idempotency === true &&
        capabilities.signedQuotes === true &&
        capabilities.exactVariants === true &&
        capabilities.lookupByReference === true &&
        capabilities.collectOnDelivery === false
      );
    },
    async quote(payload) {
      if (
        !liveEnabled() ||
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload)
      )
        throw unavailable();
      return request(config, "/quotes", payload);
    },
    async submit(payload, beforeSend) {
      if (!liveEnabled() || !identifier(payload?.reference))
        throw unavailable();
      return request(config, "/orders", payload, payload.reference, beforeSend);
    },
    async lookup(reference) {
      if (!identifier(reference)) throw unavailable();
      return request(config, "/orders/" + reference);
    },
    ...(config.pollTracking ? {
      async tracking(reference) {
        if (!identifier(reference)) throw unavailable();
        return request(config, "/orders/" + reference + "/tracking");
      },
    } : {}),
  };
}
module.exports = { adapter, liveEnabled };
