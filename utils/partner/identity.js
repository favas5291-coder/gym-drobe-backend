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
async function manualMatches(Product, urls, session) {
  const hits = new Map(urls.map((url) => [url, []]));
  // Indexed string ranges are used instead of a union of regular expressions,
  // which MongoDB can rewrite into a scan of the entire sourcing index.
  // Query the raw collection so the URL setter does not normalize range bounds.
  const bases = [...new Set(urls.map((url) => url.split("?")[0]))];
  const cursor = Product.collection.find(
    {
      $or: [
        {
          meeshoProductLink: {
            $in: bases.flatMap((base) => [base, base + "/"]),
          },
        },
        ...bases.flatMap((base) =>
          ["?", "#", "/?", "/#"].map((suffix) => ({
            meeshoProductLink: {
              $gte: base + suffix,
              $lt: base + suffix + "\uffff",
            },
          })),
        ),
      ],
    },
    {
      projection: {
        meeshoProductLink: 1,
        supplier: 1,
        partnerListing: 1,
        brand: 1,
        isActive: 1,
      },
      session,
    },
  );
  for await (const product of cursor) {
    const candidates = hits.get(canonicalUrl(product.meeshoProductLink));
    if (candidates?.length < 2) candidates.push(product);
  }
  return hits;
}
module.exports = { canonicalUrl, manualMatches };
