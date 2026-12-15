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
  "variantPrices.color": 1, "variantPrices.size": 1, "variantPrices.customerUnitAmount": 1,
};
const { searchCache } = require("./searchCache");
const { read, invalidate, start } = searchCache(async () => {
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
  const fresh = ids.length ? await Product.aggregate([
    { $match: { ...visible, _id: { $in: ids } } },
    { $project: { ...cardProjection, description:metadata.description, tags: 1, searchAliases: 1, optionLabels: 1 } },
  ]).option({ maxTimeMS: 1500 }) : [];
  const byId = new Map(fresh.map(row => [String(row._id), row]));
  const rows = result.matches.flatMap(({product}) => {
    const card = byId.get(String(product._id));
    return card ? [{ ...customerView(card), id: String(card._id) }] : [];
  });
  const answers = searchCatalogue(rows, term, { limit: 4 });
  // Rebuild labels from matches whenever even one candidate is hidden,
  // including the small window between a save and cache invalidation.
  const labels = stale || fresh.length !== ids.length ? answers : result;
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

module.exports = { suggestions, invalidate, start };
