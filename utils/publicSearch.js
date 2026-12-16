const { visible, customerView, compactPreviews } = require("./partner/storeVisibility");
const Product = require("../models/Product");
const { cardProjection } = require("./catalogueCards");
const { createSearchIndex, searchCatalogue } = require("./storefrontSearchEngine.cjs");

// Only searchable public fields live in this short-lived index. Fetch photos,
// stock and customer prices again for the small set about to be returned.
const metadata = {
  catalogueOnly: 1, name: 1, brand: 1, category: 1, subcategory: 1, gender: 1, tags: 1, searchAliases: 1,
  description: { $substrCP: [{ $ifNull: ["$description", ""] }, 0, 1600] },
  price: 1, discount: 1, availabilityOptions: 1, stock: 1, colors: 1, sizes: 1, variants: 1, optionLabels: 1,
  stockStatus: 1, "delivery.available": 1,
  "variantPrices.color": 1, "variantPrices.size": 1, "variantPrices.customerUnitAmount": 1,
};
const { searchCache } = require("./searchCache");
const { read, invalidate, start, markChanged } = searchCache(async () => {
  const rows = await Product.aggregate([{ $match: visible }, { $project: metadata },
    compactPreviews({ includeStatus: false })])
    .option({maxTimeMS:2500,batchSize:1000});
  return createSearchIndex(rows.map(customerView));
});

async function suggestions(term, timings) {
  const begin = performance.now();
  const {index:source, stale} = await read();
  const loaded = performance.now();
  const result = searchCatalogue(source, term, { limit: 20 });
  const ids = result.matches.map(match => match.product._id);
  const ranked = performance.now();
  // Most queries can fill all four suggestions from the leading rows.
  // Only transfer additional galleries and variants if matches fell away.
  const cards = group => Product.aggregate([
    { $match: { ...visible, _id: { $in: group } } },
    { $project: { ...cardProjection, description:metadata.description, tags: 1, searchAliases: 1, optionLabels: 1 } },
  ]).option({ maxTimeMS: 1500 });
  function rerank(items) {
    const byId = new Map(items.map(row => [String(row._id), row]));
    const rows = result.matches.flatMap(({product}) => {
      const card = byId.get(String(product._id));
      return card ? [{ ...customerView(card), id: String(card._id) }] : [];
    });
    return searchCatalogue(rows, term, { limit: 4 });
  }
  const lead = ids.slice(0,4);
  let fresh = lead.length ? await cards(lead) : [];
  let answers = rerank(fresh);
  let requested = lead.length;
  if (answers.matches.length < 4 && ids.length > lead.length) {
    requested = ids.length;
    fresh = fresh.concat(await cards(ids.slice(lead.length)));
    answers = rerank(fresh);
  }
  // Rebuild labels from matches whenever even one candidate is hidden,
  // including the small window between a save and cache invalidation.
  const labels = stale || fresh.length !== requested ? answers : result;
  if (timings) {
    timings.index = loaded - begin;
    timings.rank = ranked - loaded;
    timings.cards = performance.now() - ranked;
  }
  return {
    matches: answers.matches.map(({product, price, available, color, size}) => ({
      price, available, color, size,
      product: { catalogueOnly:product.catalogueOnly, previewStatus: product.previewStatus, offerUntil:product.offerUntil, listComparison:product.listComparison, variantPrices:product.variantPrices?.filter(v=>(v.color||null)===(color||null)&&(v.size||null)===(size||null)), id: product.id, name: product.name, gender: product.gender, image: product.image,
        images: product.images, colorImages: product.colorImages, colors: product.colors },
    })),
    categories: labels.categories, brands: labels.brands, correctedQuery: labels.correctedQuery,
    related: labels.related, suggestedQueries: labels.suggestedQueries, broaderQuery: labels.broaderQuery,
  };
}

module.exports = { suggestions, invalidate, start, markChanged };
