const express = require("express");
const { createHash } = require("node:crypto");
const mongoose = require("mongoose");
const sharp = require("sharp");
const { protect, adminOnly } = require("../middleware/authMiddleware");

const schema = new mongoose.Schema({
  _id: String,
  bytes: { type: Buffer, required: true },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  createdAt: { type: Date, default: Date.now },
});
const Artwork = mongoose.models.PromotionArtwork || mongoose.model("PromotionArtwork", schema);
const router = express.Router();
const maxBytes = 700 * 1024;

// Limit parsing to the raster formats advertised by the editor. Never accept
// markup, remote fetch instructions, or animation as banner input.
async function encodeArtwork(base64) {
  if (typeof base64 !== "string" || base64.length > Math.ceil(maxBytes / 3) * 4) {
    throw new Error("Image is missing or too large");
  }
  const input = Buffer.from(base64, "base64");
  if (input.length > maxBytes || input.toString("base64") !== base64) {
    throw new Error("Invalid image");
  }
  const signature = input.subarray(0, 12).toString("hex");
  if (!/^(ffd8ff|89504e470d0a1a0a|52494646.{8}57454250)/.test(signature)) {
    throw new Error("Unsupported image");
  }
  const image = sharp(input, { limitInputPixels: 18000000, failOn: "warning" });
  const { pages, format } = await image.metadata();
  if (pages > 1 || !["jpeg", "webp", "png"].includes(format)) throw new Error("Invalid format");
  // Re-encoding strips EXIF and GPS information. Preserve logos' transparency.
  const bytes = await image.rotate().resize(1920, 1920, {
    fit: "inside", withoutEnlargement: true,
  }).webp({ quality: 84 }).toBuffer();
  if (bytes.length > maxBytes) throw new Error("Image is too large");
  return bytes;
}

router.post("/admin/artwork", protect, adminOnly, async (req, res) => {
  let bytes;
  try {
    bytes = await encodeArtwork(req.body?.base64);
  } catch {
    return res.status(400).json({
      success: false, message: "Choose a smaller, static PNG, JPEG or WebP banner.",
    });
  }
  const id = createHash("sha256").update(bytes).digest("hex");
  await Artwork.updateOne({ _id: id }, {
    $setOnInsert: { bytes, uploadedBy: req.user._id },
  }, { upsert: true });
  return res.json({ success: true, path: "/promotions/artwork/" + id });
});

// Public creative only. A content change always gets a new URL.
router.get("/artwork/:id", async (req, res) => {
  if (!/^[a-f0-9]{64}$/.test(req.params.id)) return res.sendStatus(404);
  const row = await Artwork.findById(req.params.id).select("bytes");
  if (!row) return res.sendStatus(404);
  return res.type("image/webp")
    .set("X-Content-Type-Options", "nosniff")
    .set("Cache-Control", "public, max-age=604800, immutable")
    .send(Buffer.from(row.bytes));
});

module.exports = router;
module.exports.encodeArtwork = encodeArtwork;
