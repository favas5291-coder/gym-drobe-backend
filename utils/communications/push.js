"use strict";
const crypto = require("node:crypto");
const { invalid } = require("./policy");
const hash = s => crypto.createHash("sha256").update(s).digest("hex");
const encode = b => b.toString("base64url");
function bytes(value, length) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  const b = Buffer.from(value, "base64url");
  if (b.length !== length || encode(b) !== value) throw invalid();
  return b;
}
function validate(sub) {
  if (typeof sub?.endpoint !== "string" || sub.endpoint.length > 2048) throw invalid();
  let url;
  try { url = new URL(sub.endpoint); } catch { throw invalid(); }
  const hosts = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
  if (url.protocol !== "https:" || !hosts.includes(url.hostname) || url.port || url.username ||
      url.password || url.hash || url.pathname.length < 9 || url.href !== sub.endpoint) throw invalid();
  bytes(sub.keys?.auth, 16);
  const point = bytes(sub.keys?.p256dh, 65);
  if (point[0] !== 4) throw invalid();
  try { crypto.ECDH.convertKey(point, "prime256v1"); } catch { throw invalid(); }
  return {endpoint: url.href, keys: {auth: sub.keys.auth, p256dh: sub.keys.p256dh}};
}
// Prefer dedicated deployment keys. Only this production service can use
// the existing 256-bit messaging secret as input to HKDF. Domain separation
// keeps the VAPID key, subscription encryption and reminder keys distinct.
// A false switch, a partial explicit configuration or a staging copy stays off.
function config(env = process.env) {
  try {
    let secret, d;
    if (env.GYMDROBE_WEB_PUSH !== undefined || env.GYMDROBE_PUSH_STORAGE_KEY || env.GYMDROBE_VAPID_PRIVATE) {
      if (env.GYMDROBE_WEB_PUSH !== "true") return null;
      secret = bytes(env.GYMDROBE_PUSH_STORAGE_KEY, 32);
      d = env.GYMDROBE_VAPID_PRIVATE;
    } else {
      if (env.RENDER_SERVICE_ID !== "srv-db29gvflot8c73ecndlg" ||
          env.NODE_ENV === "test" || (env.GYMDROBE_ENV && env.GYMDROBE_ENV !== "production") ||
          !/^[0-9a-f]{64}$/i.test(env.REMINDER_SECRET || "")) return null;
      const derive = purpose => Buffer.from(crypto.hkdfSync("sha256",
        Buffer.from(env.REMINDER_SECRET,"hex"),"gymdrobe.com/web-push/v1",purpose,32));
      secret = derive("subscriptions/aes-256-gcm");
      d = encode(derive("vapid/p-256"));
    }
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(bytes(d, 32));
    const pk = ecdh.getPublicKey();
    const key = crypto.createPrivateKey({format:"jwk", key: { kty:"EC", crv:"P-256", d,
      x:encode(pk.subarray(1,33)), y:encode(pk.subarray(33)) }});
    return {secret, key, publicKey: encode(pk)};
  } catch { return null; }
}
function seal(sub, owner, secret) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", secret, iv);
  c.setAAD(Buffer.from(owner));
  const data = Buffer.concat([c.update(JSON.stringify(validate(sub))), c.final()]);
  return Buffer.concat([iv,c.getAuthTag(),data]).toString("base64");
}
function open(device, secret) {
  const data = Buffer.from(device.encrypted, "base64");
  const c = crypto.createDecipheriv("aes-256-gcm", secret, data.subarray(0,12));
  c.setAAD(Buffer.from(device.owner));
  c.setAuthTag(data.subarray(12,28));
  return validate(JSON.parse(Buffer.concat([c.update(data.subarray(28)),c.final()]).toString()));
}
// RFC 8291 §3.4 and RFC 8188. One short record with no personal data.
function encrypt(sub, payload) {
  const client = bytes(sub.keys.p256dh, 65);
  const server = crypto.createECDH("prime256v1");
  const pk = server.generateKeys();
  const info = Buffer.concat([Buffer.from("WebPush: info\0"),client,pk]);
  const shared = crypto.hkdfSync("sha256",server.computeSecret(client),bytes(sub.keys.auth,16),info,32);
  const salt = crypto.randomBytes(16);
  const key = crypto.hkdfSync("sha256",shared,salt,"Content-Encoding: aes128gcm\0",16);
  const nonce = crypto.hkdfSync("sha256",shared,salt,"Content-Encoding: nonce\0",12);
  const c = crypto.createCipheriv("aes-128-gcm",key,nonce);
  const header = Buffer.from([0,0,16,0,65]);
  const plaintext = Buffer.from(JSON.stringify(payload) + "\x02");
  if (plaintext.length > 3800) throw invalid();
  return Buffer.concat([salt,header,pk,c.update(plaintext),c.final(),c.getAuthTag()]);
}
async function send(device, payload, cfg = config(), request = fetch) {
  const sub = open(device, cfg.secret);
  const part = obj => encode(Buffer.from(JSON.stringify(obj)));
  const jwt = part({typ:"JWT",alg:"ES256"}) + "." + part({aud: new URL(sub.endpoint).origin,
    exp: Math.floor(Date.now()/1000)+1200, sub:"https://www.gymdrobe.com/"});
  const sig = crypto.sign("sha256", Buffer.from(jwt), {key:cfg.key,dsaEncoding:"ieee-p1363"});
  const res = await request(sub.endpoint, { method:"POST", redirect:"error",
    headers: { "Content-Type":"application/octet-stream", "Content-Encoding":"aes128gcm",
      Authorization:"vapid t=" + jwt + "." + encode(sig) + ", k=" + cfg.publicKey,
      TTL:"900", Topic:payload.tag },
    body:encrypt(sub,payload), signal:AbortSignal.timeout(6000) });
  await res.body?.cancel().catch(() => {});
  return res.status;
}
module.exports = { hash, config, validate, seal, open, send };
