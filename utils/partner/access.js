const crypto = require("node:crypto");
const { isIP } = require("node:net");
const { readPublic, publicAddress } = require("../productSource");
function secureUrl(input, origin) {
  const url = new URL(input, origin);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.href.length > 2048 ||
    (origin && url.origin !== origin)
  )
    throw Error("Choose a public HTTPS URL on the partner origin.");
  const host = url.hostname.replace(/\.$/, "");
  if (
    !host.includes(".") ||
    /(?:^|\.)(localhost|local|internal|lan|home|corp)$/i.test(host) ||
    (isIP(host) && !publicAddress(host)) ||
    host.startsWith("[")
  )
    throw Error("Use a public partner host.");
  url.hash = "";
  return url.href;
}
function key() {
  if (!/^[a-f0-9]{64}$/i.test(process.env.PARTNER_IMPORT_KEY || ""))
    throw Error("Configure the 32-byte partner encryption key.");
  return Buffer.from(process.env.PARTNER_IMPORT_KEY, "hex");
}
function encrypt(value, origin) {
  const iv = crypto.randomBytes(12),
    cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(origin));
  const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), bytes]
    .map((b) => b.toString("base64"))
    .join(".");
}
function decrypt(value, origin) {
  if (!value) return "";
  const [iv, tag, bytes] = value
    .split(".")
    .map((v) => Buffer.from(v, "base64"));
  const cipher = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(origin));
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(bytes), cipher.final()]).toString("utf8");
}
async function read(source, url, types, options = {}) {
  const address = secureUrl(url, source.origin);
  // A homepage link does not authorize sharing a saved supplier token.
  // Cover every follow-up read too, including inventory links in the feed.
  const untrusted = source.discoveredFeed === true && source.platform === "feed";
  if (untrusted && !require("./catalogueGaps").usableAddress(address, source.origin))
    throw Error("Use a public catalogue address.");
  const auth = options.anonymous || untrusted ? "" : decrypt(source.credential, source.origin);
  const shopifyAdmin =
    options.graphql &&
    new URL(address).pathname === "/admin/api/2026-10/graphql.json";
  return readPublic(address, false, {
    origin: source.origin,
    types,
    maxBytes: 3000000,
    publicCatalogue: untrusted || (options.anonymous === true && !source.credential),
    authorization:
      options.anonymous ||
      (source.platform === "shopify-admin" && !shopifyAdmin)
        ? ""
        : auth,
    ...(shopifyAdmin
      ? {
          authHeader: "X-Shopify-Access-Token",
          payload: JSON.stringify(options.graphql),
          method: "POST",
        }
      : {}),
    etag: options.etag,
    beforeRedirect: options.beforeRedirect,
  });
}
module.exports = { secureUrl, read, encrypt, decrypt };
