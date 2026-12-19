const { Listing, Connection, Failure } = require("../../models/PartnerImport");
const { read } = require("./access");
const { normalized, plain } = require("./product");
const { getDiscountedPrice } = require("../orderPricing");
const { readySupplier } = require("./worker");
function unavailable(soldOut = false) {
  return Object.assign(
    Error(
      soldOut
        ? "Sorry, this product is currently out of stock. Please choose another available option."
        : "Supplier stock, price or dispatch could not be confirmed. Refresh your bag before paying.",
    ),
    { status: 409, code: "SUPPLIER_RECHECK_REQUIRED", gymdrobe: true },
  );
}
// A fresh variant with the same labels and price can be a different item.
// Bind the saved option and supplier identity before accepting its stock.
function verifyVariantIdentity(source, saved, current, size, color, status) {
  if (status && !source.statusSales) throw unavailable();
  const requireId = Boolean(
    status ||
      (source.repairEnabled &&
        ["shopify", "shopify-admin", "woocommerce"].includes(source.platform) &&
        (saved.variants || current.variants)),
  );
  if (
    saved.optionNames &&
    (requireId || current.optionNames) &&
    JSON.stringify(saved.optionNames) !== JSON.stringify(current.optionNames)
  )
    throw unavailable();
  const matches = (v) =>
    plain(v.size, 50) === size && plain(v.color, 80) === color;
  // Legacy quantity feeds may omit IDs. Once a brand supplies an identity,
  // never let another SKU inherit the saved option just by keeping its label.
  const expected = saved.variants ? saved.variants.find(matches) : saved;
  const live = current.variants ? current.variants.find(matches) : current;
  if (
    !expected || !live ||
    (requireId && (!saved.variants || !current.variants || !expected.id || live.id !== expected.id)) ||
    (saved.variants && expected.id != null && String(live.id ?? "") !== String(expected.id)) ||
    (expected.sku &&
      String(expected.sku).trim() !== String(live.sku ?? "").trim())
  )
    throw unavailable();
}
async function verifyPartnerItems(
  items,
  products,
  reader = read,
  afterPayment = false,
  paymentMethod = "razorpay",
) {
  // Key by the server-created quote item, never by a browser-supplied key.
  // Keep snapshots in a separate result, outside the public quote.
  const retailSnapshots = new Map();
  if (products.some(p => p.catalogueOnly)) throw unavailable();
  const byProduct = new Map(
    products.filter((p) => p.partnerListing).map((p) => [String(p._id), p]),
  );
  if (!byProduct.size) return retailSnapshots;
  try {
    for (const product of byProduct.values()) {
      const listing = await Listing.findById(product.partnerListing).lean();
      if (
        product.isActive === false || product.partnerArchived || !listing?.source?.inventoryUrl ||
        (listing.product && String(listing.product) !== String(product._id)) ||
        listing.publicationHold ||
        (listing.publicationState && listing.publicationState !== "published") ||
        listing.discontinued ||
        listing.problem ||
        listing.overrides?.unpublish
      )
        throw unavailable();
      if (
        await Failure.exists({
          connection: listing.connection,
          identity: listing.externalId,
          open: true,
        })
      )
        throw unavailable();
      const source = await Connection.findById(listing.connection)
        .select("+credential")
        .lean();
      if (!source || source.paused || source.awaitingPublication ||
          (product.supplier && String(product.supplier) !== String(source.supplier)) ||
          !(await readySupplier(source.supplier)))
        throw unavailable();
      const manualRetail = !product.marketplaceAccount && source.pricingBasis !== "supplierCost";
      if (manualRetail && !afterPayment && paymentMethod !== "razorpay")
        throw Object.assign(
          Error("This bag includes items that require online payment. Choose full payment to continue."),
          { status: 409, code: "MANUAL_PREPAID_REQUIRED", gymdrobe: true },
        );
      if (source.mrpPolicy?.mode === "feed" && source.lastError)
        throw unavailable();
      await require("./mrpFeed").attach(source, { failClosed: true });
      const current = await require("./adapters").liveProduct(
        source,
        listing,
        reader,
      );
      if (
        String(
          current.id ??
            (current.url
              ? require("./identity").canonicalUrl(current.url, source.origin)
              : current.sku),
        ) !== listing.externalId ||
        current.fulfillmentReady !== true ||
        current.discontinued ||
        current.publicationRestricted ||
        current.deliveryAvailable === false
      )
        throw unavailable();
      const {fields: live, pricingDetails, withheld} = normalized(current, source, listing.overrides, {
        isolateCeilings: manualRetail,
      });
      const selected = items.filter(i => String(i.product) === String(product._id));
      if (
        source.mrpRequired &&
        !require("./mrp").exempt(source, current) &&
        (withheld || live.variantPrices.some((v) => !Number.isSafeInteger(v.mrpUnitAmount) || v.mrpUnitAmount <= 0)) &&
        !require("./verifiedOptions").coversSelection(product, live, source, selected)
      )
        throw unavailable();
      const requirements = new Map();
      for (const item of selected) {
        const size = item.selectedSize || "",
          color = item.selectedColor || "";
        if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0)
          throw unavailable();
        if (product.variantPrices?.length && !product.variantPrices.some(
          v => (v.size || "") === size && (v.color || "") === color,
        )) throw unavailable();
        const key = JSON.stringify([size, color]);
        requirements.set(key, (requirements.get(key) || 0) + item.quantity);
        const offer = live.variantPrices.find(
          (v) => v.size === size && v.color === color,
        );
        const status = live.availabilityOptions?.find(
          (v) => v.size === size && v.color === color,
        );
        // The worker also requires counted inventory for settlement listings.
        if (status && product.marketplaceAccount) throw unavailable();
        verifyVariantIdentity(
          source,
          listing.source,
          current,
          size,
          color,
          status,
        );
        const quantity = status
          ? status.remaining
          : live.colors.length
            ? live.variants[color]?.[size || "default"]
            : live.sizes.length
              ? live.variants[size]
              : live.stock;
        if (
          !afterPayment &&
          item.brandListPaise &&
          item.brandListPaise !== offer?.comparison?.reference
        )
          throw unavailable();
        if (offer && quantity === 0) throw unavailable(true);
        if (
          !offer ||
          !(quantity >= requirements.get(key)) ||
          offer.customerUnitAmount !==
            Math.round(getDiscountedPrice(product, size, color) * 100) ||
          (item.price != null &&
            offer.customerUnitAmount !== Math.round(Number(item.price) * 100))
        )
          throw unavailable();
        const index = live.variantPrices.indexOf(offer);
        const variant = current.variants?.[index] || current;
        if (variant.deliveryAvailable === false || variant.discontinued || variant.publicationRestricted)
          throw unavailable();
        if (afterPayment && item.sourcing?.manualRetail && !manualRetail) throw unavailable();
        if (manualRetail) {
          const variantId = String(variant.id ?? "");
          const saleEnd = variant.saleEnd ?? current.saleEnd;
          const snapshot = item.sourcing;
          if (afterPayment && snapshot?.manualRetail && (
            String(snapshot.connection) !== String(listing.connection) ||
            String(snapshot.supplier) !== String(source.supplier) ||
            (snapshot.sourceOrigin && snapshot.sourceOrigin !== source.origin) ||
            (snapshot.sourceProductId && snapshot.sourceProductId !== String(listing.externalId)) ||
            (snapshot.sourceSku && snapshot.sourceSku !== String(variant.sku || "")) ||
            snapshot.variantId !== variantId
          )) throw unavailable();
          if (!afterPayment) retailSnapshots.set(item, {
            ...require("./orderLink").sourceSnapshot(listing, source, variant, variantId),
            manualRetail: true,
            connection: listing.connection,
            supplier: source.supplier,
            sourceCheckedAt: new Date(),
            ...(/^[0-9]{8,14}$/.test(String(variant.barcode || variant.gtin || variant.ean || "")) &&
              {sourceBarcode:String(variant.barcode || variant.gtin || variant.ean)}),
            ...(Number.isSafeInteger(offer.mrpUnitAmount) && offer.mrpUnitAmount > 0 &&
              {checkedMrpPaise:offer.mrpUnitAmount, checkedMrpMethod:variant.mrpMethod || "Checkout MRP record"}),
            sourceUnitPaise: pricingDetails[index].sourcePaise,
            variantId,
            ...(saleEnd ? { saleEnd: new Date(Date.parse(saleEnd)) } : {}),
          });
        }
      }
    }
    return retailSnapshots;
  } catch (error) {
    if (["SUPPLIER_RECHECK_REQUIRED", "MANUAL_PREPAID_REQUIRED"].includes(error?.code) && error.gymdrobe)
      throw error;
    throw unavailable();
  }
}
async function unreservedProducts(products, reserved) {
  if (!reserved.length) return products;
  const listings = await Listing.find({
    _id: { $in: products.map((p) => p.partnerListing) },
    connection: { $in: reserved },
  })
    .select("_id")
    .lean();
  const keys = new Set(listings.map((l) => String(l._id)));
  return products.filter((p) => !keys.has(String(p.partnerListing)));
}
module.exports = { verifyPartnerItems, unreservedProducts };
