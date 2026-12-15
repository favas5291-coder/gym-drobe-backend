"use strict";
const crypto = require("node:crypto");
const http2 = require("node:http2");
const { GoogleAuth } = require("google-auth-library");
const { providerResult, encryptionKey } = require("./nativeDomain");

function credentials(env) {
  const input = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON || "{}");
  if (!/^[a-z][a-z0-9-]{4,62}$/.test(env.FCM_PROJECT_ID || "") ||
      input.type !== "service_account" || input.project_id !== env.FCM_PROJECT_ID ||
      !/^[\w.-]+@[\w.-]+\.gserviceaccount\.com$/.test(input.client_email || "") ||
      typeof input.private_key !== "string" ||
      crypto.createPrivateKey(input.private_key).asymmetricKeyType !== "rsa") {
    throw Error("PUSH_CREDENTIALS");
  }
  // The SDK receives a fixed credential type and no URL overrides.
  return {type: input.type, client_email: input.client_email, private_key: input.private_key, project_id: input.project_id};
}

function createProviders({ env = process.env, request = fetch, connect = http2.connect, now = Date.now, Auth = GoogleAuth } = {}) {
  let auth, appleJWT, appleIssued = 0;
  function appleToken() {
    const issued = Math.floor(now() / 1000);
    if (appleJWT && issued - appleIssued < 3000 && issued >= appleIssued) return appleJWT;
    if (!/^[A-Z0-9]{10}$/.test(env.APNS_KEY_ID || "") || !/^[A-Z0-9]{10}$/.test(env.APPLE_TEAM_ID || "") || env.APNS_TOPIC !== "com.gymdrobe.app") throw new Error("PUSH_CREDENTIALS");
    const key = crypto.createPrivateKey(String(env.APNS_PRIVATE_KEY || "").replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("PUSH_CREDENTIALS");
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const value = `${encode({ alg: "ES256", kid: env.APNS_KEY_ID })}.${encode({ iss: env.APPLE_TEAM_ID, iat: issued })}`;
    appleJWT = `${value}.${crypto.sign("sha256", Buffer.from(value), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
    appleIssued = issued;
    return appleJWT;
  }
  async function apns(device, token, message) {
    if (!["sandbox", "production"].includes(env.APNS_ENVIRONMENT) || device.environment !== env.APNS_ENVIRONMENT) return { state: "failed", code: "PROVIDER_ENVIRONMENT" };
    let authorization;
    try { authorization = appleToken(); }
    catch { return { state: "failed", code: "PROVIDER_CREDENTIALS" }; }
    // Persisted 'sending' has already been written. An interrupted connection
    // can have reached APNs; never turn that ambiguity into a duplicate retry.
    return new Promise(resolve => {
      let client, stream, timer, finished = false, status = 0, body = "";
      const done = result => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        stream?.close(); client?.destroy(); resolve(result);
      };
      try {
        client = connect(device.environment === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com");
        timer = setTimeout(() => done({ state: "uncertain", code: "PROVIDER_TIMEOUT" }), 10000);
        client.on("error", () => done({ state: "uncertain", code: "PROVIDER_CONNECTION" }));
        stream = client.request({ ":method": "POST", ":path": `/3/device/${token}`, authorization: `bearer ${authorization}`,
          "apns-topic": env.APNS_TOPIC, "apns-push-type": "alert", "apns-priority": "10",
          "apns-expiration": String(Math.floor(now() / 1000) + 3600), "apns-collapse-id": message.collapseId });
        stream.on("response", headers => { status = Number(headers[":status"]); });
        stream.on("data", chunk => { body += chunk; if (body.length > 16384) done({ state: "uncertain", code: "PROVIDER_RESPONSE" }); });
        stream.on("error", () => done({ state: "uncertain", code: "PROVIDER_CONNECTION" }));
        stream.on("end", () => {
          let reason = ""; try { reason = JSON.parse(body || "{}").reason; } catch { /* Keep a sanitized status. */ }
          done(providerResult(status, reason));
        });
        stream.end(JSON.stringify({ aps: { alert: { title: message.title, body: message.body }, sound: "default" }, ...message.data }));
      } catch { done({ state: "uncertain", code: "PROVIDER_CONNECTION" }); }
    });
  }
  async function fcm(_device, token, message) {
    let access;
    try {
      auth ||= new Auth({ credentials: credentials(env), scopes: ["https://www.googleapis.com/auth/firebase.messaging"] });
      let timer;
      try { access = await Promise.race([auth.getAccessToken(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("PUSH_CREDENTIALS")), 8000); })]); }
      finally { clearTimeout(timer); }
      if (typeof access !== "string" || !access) throw new Error("PUSH_CREDENTIALS");
    } catch { return { state: "failed", code: "PROVIDER_CREDENTIALS" }; }
    try {
      const response = await request(`https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: { token, notification: { title: message.title, body: message.body }, data: message.data,
          android: { priority: "normal", ttl: "3600s", collapse_key: message.collapseId,
            notification: { channel_id: "gymdrobe-orders", icon: "ic_order_notification", tag: message.collapseId } } } }),
      });
      let body = {}; try { body = await response.json(); } catch { /* A status still gives a definite rejection/acceptance. */ }
      const code = body.error?.details?.find?.(detail => detail["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError")?.errorCode;
      return providerResult(response.status, code);
    } catch { return { state: "uncertain", code: "PROVIDER_CONNECTION" }; }
  }
  let googleValid;
  function available(platform, environment) {
    if (env.GYMDROBE_NATIVE_ORDERS_ENABLED !== "true" || env.PUSH_REGISTRATION_ENABLED !== "true" ||
        env.PUSH_DELIVERY_ENABLED !== "true") return false;
    if (!platform) return available("ios", env.APNS_ENVIRONMENT) || available("android", "production");
    try {
      if (!env.PUSH_TOKEN_ENCRYPTION_KEY) return false;
      encryptionKey(env.PUSH_TOKEN_ENCRYPTION_KEY);
      if (platform === "ios") {
        if (!["sandbox", "production"].includes(environment) || environment !== env.APNS_ENVIRONMENT) return false;
        appleToken();
        return true;
      }
      if (platform === "android" && environment === "production") {
        if (!googleValid) googleValid = Boolean(credentials(env));
        return googleValid;
      }
    } catch { return false; }
    return false;
  }
  return {
    available,
    send(device, token, message) {
      if (!available(device.platform, device.environment)) return { state: "cancelled", code: "CHANNEL_DISABLED" };
      return device.platform === "ios" ? apns(device, token, message) : fcm(device, token, message);
    },
  };
}
module.exports = { createProviders };
