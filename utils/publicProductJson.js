"use strict";

const { promisify } = require("node:util");
const zlib = require("node:zlib");
const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);
const payload = Symbol("public product JSON size");

// Only call on anonymous public catalogue results. No tokens, account state,
// reflected secrets, private inventory, checkout quotes or order responses.
// No response cache: each request still sees its own current availability.
async function publicProductJson(req, res, body) {
  res.vary?.("Accept-Encoding");
  if (!req.acceptsEncodings || !res.type || !res.send) return res.json(body);
  const encoding = req.acceptsEncodings("br", "gzip", "identity");
  if (!encoding) return res.status(406).end();
  const json = JSON.stringify(body);
  const length = Buffer.byteLength(json);
  res.type("application/json; charset=utf-8");
  let output = json;
  const required = !req.acceptsEncodings("identity");
  if ((required || length >= 1024) && (encoding === "br" || encoding === "gzip")) {
    const bytes = encoding === "br" ? await brotli(json, {params:{
      [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
    }}) : await gzip(json, {level:4});
    if (required || bytes.length < length) {
      res.set("Content-Encoding", encoding);
      output = bytes;
    }
  }
  res[payload] = {original: length, sent: output === json ? length : output.length};
  return res.send(output);
}

module.exports = { publicProductJson, payload };
