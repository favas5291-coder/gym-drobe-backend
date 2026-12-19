// Run with mongosh inside the intended database, using an authorized read-only role.
// Nothing here creates a collection, updates inventory, or connects to a supplier.
const capturedAt = new Date().toISOString();
const products = db.products.aggregate([
  { $match: {
    isActive: true, catalogueOnly: { $ne: true }, partnerArchived: { $ne: true },
    partnerListing: null, marketplaceListing: null, marketplaceAccount: null,
    "fulfillment.stockSource": "gymdrobe", "fulfillment.dispatchBy": "gymdrobe",
    "delivery.available": true, "availabilityOptions.0": { $exists: false },
  } },
  { $project: {
    _id: { $toString: "$_id" }, name: 1, brand: 1, description: 1, category: 1,
    isActive: 1, catalogueOnly: 1, offerStarted: 1, offerUntil: 1,
    "delivery.available": 1, "fulfillment.stockSource": 1, "fulfillment.dispatchBy": 1,
    "fulfillment.preparationDaysMin": 1, "fulfillment.preparationDaysMax": 1,
    returnPolicy: 1, returnsEligible: 1, returnRequestTypes: 1, returnWindowDays: 1, returnConditions: 1,
    price: 1, discount: 1, sizes: 1, colors: 1, variants: 1, stock: 1, optionLabels: 1,
    "variantPrices.size": 1, "variantPrices.color": 1, "variantPrices.mrpUnitAmount": 1,
    "variantPrices.customerUnitAmount": 1, "variantPrices.taxInclusive": 1,
    image: 1, images: 1, "colorImages.color": 1, "colorImages.images": 1,
  } },
  { $sort: { _id: 1 } },
  { $limit: 5001 },
], { maxTimeMS: 30000 }).toArray();
if (products.length > 5000) throw new Error("Too many products for offline review.");
print(JSON.stringify({ capturedAt, products }));
