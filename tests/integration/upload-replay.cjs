"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const sharp = require("sharp");
const { M } = require("../../utils/marketplace/service");

module.exports = async function interruptedUpload({ base, server, user, token, fixture, kind }) {
  const buffer = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#dd1155" } }).png().toBuffer();
  const payload = JSON.stringify({ kind, mime: "image/png", base64: buffer.toString("base64") });
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + token(user) };
  const filter = { owner: user._id, kind };
  const initialCount = await M.Media.countDocuments(filter);
  for (const transferred of [0, Math.floor(payload.length / 2)]) {
    // Synchronize on the actual receiving socket so the two breaks occur
    // after request headers and during the body, respectively.
    const req = http.request(base + "/media", {
      method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(payload) },
    });
    const closed = new Promise(resolve => req.on("error", resolve));
    server.prependOnceListener("request", incoming => {
      if (transferred) incoming.once("data", () => req.destroy());
      else req.destroy();
    });
    req.flushHeaders();
    if (transferred) req.write(payload.slice(0, transferred));
    await closed;
    assert.equal(await M.Media.countDocuments(filter), initialCount);
  }

  const upload = () => fetch(base + "/media", { method: "POST", headers, body: payload });
  // Drop the response at the socket only once the route has committed and
  // attempts to send its acknowledgement.
  server.prependOnceListener("request", (_incoming, response) => {
    response.end = function loseAcknowledgement() {
      assert.equal(response.statusCode, 200);
      response.destroy();
      return response;
    };
  });
  await assert.rejects(upload(), /fetch failed/);
  assert.equal(await M.Media.countDocuments(filter), initialCount + 1);
  const accepted = await upload();
  assert.equal(accepted.status, 200);
  const { media } = await accepted.json();
  assert.equal(await M.Media.countDocuments(filter), initialCount + 1);
  if (kind === "product") {
    const body = JSON.stringify({ requestId: crypto.randomUUID(), draft: { ...fixture.draft, images: [media.url] } });
    const save = async () => {
      const result = await fetch(base + "/listings", { method: "POST", headers, body });
      assert.equal(result.status, 200);
      return (await result.json()).listing;
    };
    const first = await save();
    assert.equal((await save()).id, first.id);
    assert.deepEqual((await M.Listing.findById(first.id)).draft.images, [media.url]);
  }
};
