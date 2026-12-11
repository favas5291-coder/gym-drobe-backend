const { secureUrl } = require("./access");

function canonicalUrl(value, origin) {
  const url = new URL(secureUrl(value, origin));
  for (const key of [...url.searchParams.keys()])
    if (/^(utm_.*|gclid|fbclid|msclkid|_pos|_sid|_ss)$/i.test(key))
      url.searchParams.delete(key);
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.href;
}

// Older editor records have only a private source link. Narrow the indexed
// candidates by path, then compare query parameters with the same canonicalizer.
async function manualMatches(Product, canonical, session) {
  const base = canonical.split("?")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hits = [];
  const cursor = Product.find({
    meeshoProductLink: { $regex: "^" + base + "/?(?:[?#]|$)" },
  })
    .select("+meeshoProductLink +supplier +partnerListing brand isActive")
    .session(session)
    .cursor();
  for await (const product of cursor) {
    if (canonicalUrl(product.meeshoProductLink) === canonical)
      hits.push(product);
    if (hits.length === 2) break;
  }
  return hits;
}
module.exports = { canonicalUrl, manualMatches };
