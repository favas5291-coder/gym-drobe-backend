"use strict";
const { createHash } = require("node:crypto");
const { fetchPage } = require("./crawl");
const { normalizeProductVideo } = require("../productVideo");

// A photo is selectable only if its variant, image ID or explicit colour
// metadata ties it to one colour. Gallery position and filenames are not proof.
function label(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}
function explicitColor(value) {
  return label(value)
    .match(/^colou?r\s*[_:=]\s*(.+)$/i)?.[1]
    ?.toLowerCase();
}
function urlOf(image) {
  return typeof image === "string" ? image : image?.src || image?.url;
}
function galleries(variants, images = [], productId) {
  if (!Array.isArray(variants) || !Array.isArray(images)) return [];
  const groups = new Map();
  const byVariant = new Map();
  const byId = new Map();
  const claims = new Map();
  for (const variant of variants) {
    const color = label(variant?.color);
    if (!color) continue;
    const key = color.toLowerCase();
    if (groups.has(key) && groups.get(key).color !== color) return [];
    if (!groups.has(key)) groups.set(key, { color, images: [] });
    if (variant.id != null) {
      if (byVariant.has(String(variant.id))) return [];
      byVariant.set(String(variant.id), key);
    }
  }
  if (!groups.size) return [];
  for (const image of images) {
    if (image?.id == null) continue;
    const id = String(image.id);
    byId.set(id, byId.has(id) ? null : image);
  }
  function claim(image, key) {
    const url = urlOf(image);
    if (typeof url !== "string" || !url) return;
    if (
      image.product_id != null &&
      String(image.product_id) !== String(productId)
    )
      return;
    const tag = explicitColor(image.alt ?? image.altText);
    const previous = claims.get(url);
    if ((previous !== undefined && previous !== key) || (tag && tag !== key)) {
      claims.set(url, null);
      return;
    }
    claims.set(url, key);
  }
  for (const variant of variants) {
    const key = label(variant?.color).toLowerCase();
    if (!groups.has(key)) continue;
    const image = variant.featured_image ?? variant.image;
    if (image) claim(image, key);
    const id = variant.image_id ?? image?.id;
    if (id != null) {
      const photo = byId.get(String(id));
      if (photo && (!urlOf(image) || urlOf(photo) === urlOf(image)))
        claim(photo, key);
    }
    if (Array.isArray(variant.images))
      for (const photo of variant.images) claim(photo, key);
  }
  for (const image of images) {
    if (!image) continue;
    if (Array.isArray(image.variant_ids)) {
      for (const id of image.variant_ids) {
        const key = byVariant.get(String(id));
        if (key) claim(image, key);
      }
    }
    const key = explicitColor(image.alt ?? image.altText);
    if (key) claim(image, key);
  }
  // Give every supported colour a lead image before assigning alternates.
  for (const [url, key] of claims) {
    const group = groups.get(key);
    if (group && group.images.length < 20) group.images.push(url);
  }
  const rows = [...groups.values()]
    .filter((row) => row.images.length)
    .slice(0, 50);
  let free = 100 - rows.length;
  for (const row of rows) {
    if (row.images.length > free + 1) row.images.length = free + 1;
    free -= row.images.length - 1;
  }
  return rows;
}

// Shopify's catalogue includes a featured photo but omits the other photos'
// labels. Read the permitted product media once per set of image bindings.
function revision(row) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.id,
        row.url,
        row.images,
        row.colorImages,
        row.variants?.map((v) => [v.id, v.color]),
      ]),
    )
    .digest("hex");
}
function complete(row, detail) {
  if (detail?.id !== row.id || !Array.isArray(detail.media)) return false;
  const gallery = new Set(row.images);
  const images = detail.media.filter(
    (i) => i?.media_type === "image" && gallery.has(i.src),
  );
  const variants = (row.colorImages || []).map((g) => ({
    color: g.color,
    images: g.images,
  }));
  for (const v of row.variants || []) {
    if (v.color && !variants.some((g) => g.color === v.color))
      variants.push({ color: v.color });
  }
  const colorImages = galleries(variants, images, row.id);
  const video = detail.media.find(
    (i) => i?.media_type === "video" && Array.isArray(i.sources),
  );
  // Optional Shopify CDN video. Ignore unsupported or unapproved embeds.
  const file = video?.sources.find(
    (s) =>
      s?.mime_type === "video/mp4" &&
      /^https:\/\/cdn\.shopify\.com\//i.test(s.url),
  );
  const stamp = revision(row);
  if (file) {
    try {
      row.videoUrl = normalizeProductVideo(file.url);
    } catch {
      /* no authorised direct video */
    }
  }
  row.colorImages = colorImages;
  row.mediaRevision = stamp;
  return true;
}

const nextCandidate = new Map();
async function enrich(source, rows, reader, Listing, { prepare = false, activate = false } = {}) {
  if (source.platform !== "shopify" || !source.repairEnabled) return;
  // Product price checks are independent of gallery readiness.
  let candidates = rows.filter(row =>
    row.id != null && row.inventoryUrl?.endsWith(".json"),
  );
  if (!candidates.length) return;
  const prior = await Listing.find({
    ...(activate ? require("./activation").scope(source._id) : { connection: source._id }),
    externalId: { $in: candidates.map((row) => String(row.id)) },
  })
    .select(
      "externalId source.mediaRevision source.colorImages source.videoUrl source.pageMrp" +
        (prepare || activate ? " prepared.raw.pageMrp" : ""),
    )
    .lean();
  const cache = new Map(prior.map(r => {
    const draft = r.prepared?.raw?.pageMrp;
    const live = r.source?.pageMrp;
    // A private preview must rotate past its previous probes, yet never
    // feed unpublished evidence into a live sync or checkout.
    const newer = draft && draft.attemptedAt > (live?.attemptedAt || live?.checkedAt || 0);
    // Newly found evidence during a private check can prompt a fresh official
    // read. Never apply the draft or bypass a supplier retry window.
    if (activate && newer && draft.outcome === "evidence" && live?.outcome === "missing" &&
        !(live.retryAfter > Date.now()))
      return [String(r.externalId), { ...r.source, pageMrp: undefined, recheck: true }];
    return [String(r.externalId), prepare && newer ? { ...r.source, pageMrp: draft } : r.source];
  }));
  if (activate) candidates = candidates.filter(row => cache.has(String(row.id)));
  await require("./pageMrp").enrichPrices(source, candidates, reader, cache);
  const pending = [];
  for (const row of candidates) {
    if (!Array.isArray(row.colorImages) || !Array.isArray(row.images)) continue;
    if (row.sitemapProduct && row.mediaRevision) continue;
    const saved = cache.get(String(row.id));
    if (
      saved?.mediaRevision === revision(row) &&
      Array.isArray(saved.colorImages)
    ) {
      row.colorImages = saved.colorImages;
      row.mediaRevision = saved.mediaRevision;
      if (saved.videoUrl) row.videoUrl = saved.videoUrl;
      continue;
    }
    // At most one extra, rate-limited request per page. Prioritise verified
    // products and skip catalogue rows that are still waiting for a supplier.
    try {
      if (
        source.mrpRequired &&
        !require("./mrp").exempt(source, row) &&
        !require("./mrp").stats(row, source).verified
      )
        continue;
      pending.push(row);
    } catch {
      /* Price evidence remains under review. */
    }
  }
  if (!pending.length) return;
  // Rotate after failures so one unavailable page cannot block the rest.
  const index = nextCandidate.get(source.origin) || 0;
  const choice = pending[index % pending.length];
  if (nextCandidate.size >= 200) nextCandidate.clear();
  nextCandidate.set(source.origin, index + 1);
  try {
    const response = await fetchPage(
      source,
      choice.inventoryUrl.replace(/\.json$/, ".js"),
      ["application/json", "text/javascript", "application/javascript"],
      reader,
    );
    complete(choice, JSON.parse(response.buffer.toString()));
  } catch {
    /* Featured photos remain usable. Retry on a later sync. */
  }
}
module.exports = { galleries, enrich, complete };
