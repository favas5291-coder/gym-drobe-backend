const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const express = require("express");
const router = require("../routes/promotionArtwork");

test("promotion artwork re-encodes a wide image without stretching or metadata", async () => {
  const image = await sharp({
    create: { width: 2400, height: 600, channels: 3, background: "#153c31" },
  }).png().withMetadata().toBuffer();
  const bytes = await router.encodeArtwork(image.toString("base64"));
  const info = await sharp(bytes).metadata();
  assert.equal(info.width, 1920);
  assert.equal(info.height, 480);
  assert.equal(info.format, "webp");
  assert.equal(info.exif, undefined);
});

test("campaign artwork rejects markup, malformed images, extra bytes and oversized input", async () => {
  for (const input of [
    undefined, "!", Buffer.from("<svg/>").toString("base64"),
    Buffer.from("ffd8ff001000", "hex").toString("base64"),
    "a".repeat(1000000),
  ]) await assert.rejects(router.encodeArtwork(input));
});

test("unauthenticated clients cannot upload artwork or query arbitrary artwork IDs", async t => {
  const server = express().use(router).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await require("node:events").once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  assert.equal((await fetch(url + "/admin/artwork", { method: "POST" })).status, 401);
  assert.equal((await fetch(url + "/artwork/invalid")).status, 404);
});
