const M = require("../../models/Marketplace");
const D = require("../marketplace/domain");
const { hundredths } = require("./pricing");

// Reuse commercial approvals and protected settlement amounts for an enrolled supplier.
// Ordinary legacy suppliers keep their existing order sourcing workflow.
async function applyCommercial({
  supplier,
  product,
  publish = product.isActive,
  raw,
  fields,
  source,
  session,
}) {
  if (!supplier?.marketplaceAccount) return true;
  const account = await M.Account.findById(supplier.marketplaceAccount).session(
    session,
  );
  if (
    process.env.MARKETPLACE_ENABLED !== "true" ||
    !account ||
    account.status !== "active" ||
    account.acceptance?.digest !== account.termsDigest ||
    !account.business.brands.includes(fields.brand) ||
    !account.business.categories.includes(fields.category)
  )
    return false;
  if (!raw.commercialDetails) return false;
  const offers = raw.variants || [raw];
  const draft = D.draft(
    {
      ...raw.commercialDetails,
      name: fields.name,
      brand: fields.brand,
      category: fields.category,
      description: fields.description,
      images: fields.images,
      material: fields.material,
      careInstructions: fields.careInstructions,
      specifications: fields.specifications,
      variants: offers.map((v, i) => ({
        size: v.size || null,
        color: v.color || null,
        supplierSku: v.sku,
        supplierUnitAmount: hundredths(
          v.supplierCost ?? raw.supplierCost,
          "contract supplier cost",
          10000000000,
        ),
        mrpUnitAmount: fields.variantPrices[i].mrpUnitAmount,
        stock: v.availability === false ? 0 : Number(v.stock),
      })),
    },
    true,
  );
  const reviewed = D.reviewPrices(
    draft,
    fields.variantPrices.map((v, i) => ({
      size: v.size || null,
      color: v.color || null,
      customerUnitAmount: v.customerUnitAmount,
      taxRateBps: offers[i].taxRateBps ?? raw.taxRateBps,
    })),
  );
  let listing = await M.Listing.findOne({ product: product._id }).session(
    session,
  );
  if (!listing)
    listing = new M.Listing({ product: product._id, supplier: account._id });
  const terms = {
    ...draft,
    variants: reviewed,
    terms: account.terms,
    termsDigest: account.termsDigest,
  };
  const digest = D.digest(JSON.stringify(terms));
  if (
    listing.live?.partnerDigest !== digest ||
    !product.marketplaceCommercial
  ) {
    listing.offerRevision++;
    const live = {
      ...terms,
      offerRevision: listing.offerRevision,
      partnerDigest: digest,
    };
    Object.assign(listing, {
      draft,
      live,
      approvedCandidate: live,
      status: publish ? "published" : "approved",
      sourceUrl: product.meeshoProductLink,
      reviewedBy: source.configuredBy,
      reviewedAt: new Date(),
    });
    await listing.save({ session });
    product.marketplaceCommercial = live;
  } else if (["approved", "published"].includes(listing.status) && (listing.status === "published") !== publish) {
    listing.status = publish ? "published" : "approved";
    await listing.save({session});
  }
  product.marketplaceListing = listing._id;
  product.marketplaceAccount = account._id;
  product.returnsEligible = draft.returnsEligible;
  product.returnWindowDays = draft.returnWindowDays;
  product.returnRequestTypes = draft.returnRequestTypes;
  product.returnConditions = draft.returnConditions;
  product.fulfillment = {
    stockSource: "supplier",
    dispatchBy: "supplier",
    preparationDaysMin: draft.shippingLeadDays,
    preparationDaysMax: draft.shippingLeadDays,
    supplierStockConfirmedAt: new Date(),
  };
  return true;
}
module.exports = { applyCommercial };
