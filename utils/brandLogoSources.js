const sharp = require("sharp");
const { readPublic } = require("./productSource");
const { fail } = require("./marketplace/domain");

function websiteUrl(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.port && !url.username && !url.password && url.href.length <= 2048) return url.href;
  } catch { /* report one actionable validation error */ }
  fail("Enter a public HTTPS website.");
}

function logoSources(html, page) {
  const sources = new Set();
  function add(value) {
    if (typeof value !== "string" || !value.trim()) return;
    try {
      const url = new URL(value.replaceAll("&amp;", "&"), page);
      if (url.protocol === "https:" && !url.username && !url.password) sources.add(url.href);
    } catch { /* Skip malformed markup. */ }
  }
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      const nodes = [].concat(JSON.parse(match[1])).flatMap(n => [].concat(n?.["@graph"] || n));
      for (const node of nodes) if ([].concat(node?.["@type"]).some(t => ["Organization", "Corporation", "Brand", "OnlineStore"].includes(t))) {
        for (const logo of [].concat(node.logo || [])) add(typeof logo === "string" ? logo : logo?.contentUrl || logo?.url);
      }
    } catch { /* Skip invalid metadata. */ }
  }
  for (const header of html.matchAll(/<header\b[^>]*>([\s\S]*?)<\/header\s*>/gi)) {
    for (const [img] of header[1].matchAll(/<img\b[^>]*>/gi)) if (/logo|wordmark/i.test(img)) add(img.match(/\ssrc\s*=\s*["']([^"']+)/i)?.[1]);
  }
  return [...sources].slice(0, 3);
}

async function discover(value, read = readPublic) {
  const url = websiteUrl(value);
  let page;
  try { page = await read(url); } catch { fail("Couldn’t read that website. Check the address or upload a logo.", 422); }
  const sources = logoSources(page.buffer.toString(), page.url);
  const candidates = await Promise.all(sources.map(async source => {
    try {
      const image = await read(source, true, { types: ["image/jpeg", "image/png", "image/webp", "image/svg+xml"] });
      if (image.type === "image/svg+xml") {
        return { source:image.url, ...await require("./brandVector")(image.buffer) };
      }
      const pipeline = sharp(image.buffer, { limitInputPixels: 12000000 });
      const metadata = await pipeline.metadata();
      if (image.type !== { jpeg:"image/jpeg", png:"image/png", webp:"image/webp" }[metadata.format] || (metadata.pages || 1) > 1) return null;
      const bytes = await pipeline.rotate()
        .resize({ width: 320, height: 120, fit: "inside", withoutEnlargement: true }).webp().toBuffer();
      return { source: image.url, mime: "image/webp", base64: bytes.toString("base64") };
    } catch { return null; }
  }));
  return candidates.filter(Boolean);
}
module.exports = { websiteUrl, logoSources, discover };
