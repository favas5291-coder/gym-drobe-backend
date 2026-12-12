const Brand = require("../models/Brand");
const Product = require("../models/Product");
const { Media, Quota } = require("../models/Marketplace");
const { brandKey, brandName } = require("./brandIdentity");
const { websiteUrl } = require("./brandLogoSources");
const { matchingOffer } = require("./storefrontSearchEngine.cjs");
const storage = require("./marketplace/media");
const { fail } = require("./marketplace/domain");

async function storeArtwork(actor, input) {
  // Uses the existing image quota and validated, re-encoded marketplace media.
  await Quota.updateOne({ _id: "global" }, { $setOnInsert: { bytes: 0 } }, { upsert: true })
    .catch(error => { if (error.code !== 11000) throw error; });
  const { media } = await storage.upload(actor, { kind: "brand-logo", mime: input.mime, base64: input.base64 }, { brandArtwork: true });
  return media;
}

async function releaseArtwork(actor, media) {
  if (!media) return;
  try { await storage.remove(actor, String(media), { brandArtwork: true }); } catch (error) {
    if (![404, 409].includes(error.status)) console.warn("Unused brand artwork could not be cleared.");
  }
}

async function catalogueBrands(admin = false) {
  const [products, records] = await Promise.all([
    Product.find({ isActive: true }).select("brand price discount colors sizes stock variants variantPrices availabilityOptions").lean().maxTimeMS(2500),
    Brand.find().select(admin ? "website approved revision" : "approved.media").lean().maxTimeMS(2500),
  ]);
  const saved = new Map(records.map(record => [record._id, record]));
  const groups = new Map();
  for (const product of products) {
    const name = brandName(product.brand);
    if (!name) continue;
    const key = brandKey(name);
    const group = groups.get(key) || { key, name, count: 0, available: 0 };
    group.count++;
    const offer = matchingOffer(product);
    if (offer?.available && offer.price > 0) group.available++;
    groups.set(key, group);
  }
  const aliases = new Map();
  for (const { key } of groups.values()) {
    const spelling = key.replace(/[^\p{L}\p{N}]/gu, "");
    aliases.set(spelling, (aliases.get(spelling) || 0) + 1);
  }
  return [...groups.values()].filter(row => admin || row.available).map(row => {
    const record = saved.get(row.key);
    const logoPath = record?.approved ? `/brands/${encodeURIComponent(row.key)}/logo/${record.approved.media}` : "";
    const common = { key: row.key, name: row.name, logoPath };
    return admin ? { ...common, count: row.count, available: row.available, revision: record?.revision || 0,
      website: record?.website || "", ambiguous: aliases.get(row.key.replace(/[^\p{L}\p{N}]/gu, "")) > 1 } : common;
  }).sort((a,b) => a.name.localeCompare(b.name));
}

async function saveBrand(key, input, actor) {
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) fail("Reload the brand before saving.");
  const brand = (await catalogueBrands(true)).find(row => row.key === key);
  if (!brand) fail("Choose an existing catalogue brand.", 404);
  const website = websiteUrl(input.website);
  if (brand.revision !== input.revision) fail("This brand changed. Reopen it before saving.", 409);
  const previous = await Brand.findById(key).lean();
  const fields = { website };
  let media;
  if (input.artwork) {
    const source = websiteUrl(input.artwork.source);
    media = await storeArtwork(actor, input.artwork);
    fields.approved = { media: media.id, source };
  } else if (input.remove === true) fields.approved = null;
  try {
    const result = await Brand.updateOne({ _id: key, revision: input.revision }, { $set: fields, $inc: { revision: 1 } }, { upsert: !previous });
    if (!result.matchedCount && !result.upsertedCount) fail("This brand changed. Reopen it before saving.", 409);
  } catch (error) {
    await releaseArtwork(actor, media?.id);
    if (error.code === 11000) fail("This brand changed. Reopen it before saving.", 409);
    throw error;
  }
  if ("approved" in fields) await releaseArtwork(actor, previous?.approved?.media);
}

async function imageFor(key, id) {
  if (!/^[a-f\d]{24}$/i.test(id) || !await Brand.exists({ _id: key, "approved.media": id })) fail("Logo not found.", 404);
  const image = await Media.findOne({ _id: id, kind: "brand-logo" }).select("+content");
  if (!image) fail("Logo not found.", 404);
  return image.content;
}
module.exports = { catalogueBrands, saveBrand, imageFor };
