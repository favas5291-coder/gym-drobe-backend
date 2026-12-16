const mongoose = require("mongoose");

const Product = require("../models/Product");
const Order = require("../models/Order");

const { safeMeeshoLink } = require("./meeshoUrl");
const { Line } = require("../models/ManualFulfilment");
const { decisions } = require("./purchasing/ownership");
const { productUrl, orderLink } = require("./partner/orderLink");
const { Listing, Connection } = require("../models/PartnerImport");

// Editor-managed products predate the private purchasing queue. Keep the
// trusted, unique product reference, without exposing arbitrary parameters.
function referenceLink(value) {
  const raw = safeMeeshoLink(value);
  if (!raw) return "";
  try {
    return productUrl(raw, new URL(raw).origin).href;
  } catch {
    return "";
  }
}

// A legacy product may have been linked to an importer after checkout.
// Trust only its own listing, matching supplier, brand and unique option.
// This lookup never enrolls a historical order for automatic purchasing.
async function legacyReferences(products, items) {
  const candidates = products.filter(p => p.partnerListing && p.supplier &&
    !p.marketplaceAccount && !p.partnerArchived && p.meeshoProductLink);
  const result = new Map();
  if (!candidates.length) return result;
  const byId = rows => new Map(rows.map(r => [String(r._id), r]));
  const index = byId(candidates);
  const listings = byId(await Listing.find({
    _id: { $in: candidates.map(p => p.partnerListing) },
  }).select("product connection externalId canonical source lastVerified verificationError problem discontinued").lean());
  const sources = byId(await Connection.find({
    _id: { $in: [...listings.values()].map(l => l.connection) },
  }).select("origin supplier platform").lean());
  items.forEach((item, i) => {
    if (item.marketplace || item.sourcing) return;
    const product = index.get(String(item.product?._id || item.product));
    const listing = listings.get(String(product?.partnerListing));
    const source = sources.get(String(listing?.connection));
    if (!product || !listing || !source || !item.brand || item.brand !== product.brand ||
        String(listing.product) !== String(product._id) ||
        String(source.supplier) !== String(product.supplier) ||
        listing.discontinued || listing.problem || listing.verificationError ||
        listing.source?.discontinued || !listing.lastVerified) return;
    const variants = listing.source?.variants || [listing.source];
    if (!Array.isArray(variants)) return;
    const exact = variants.filter(v => v && (v.size || "") === (item.selectedSize || "") &&
      (v.color || "") === (item.selectedColor || ""));
    if (exact.length !== 1 || exact[0].discontinued || !exact[0].sku ||
        String(exact[0].sku).toUpperCase() !== String(item.sku || "").toUpperCase()) return;
    try {
      const ref = orderLink({
        meeshoProductLink: product.meeshoProductLink,
        variantId: String(exact[0].id ?? ""),
      }, listing, source, exact[0], Date.now());
      result.set(i, ref.sourceUrl);
    } catch { /* A moved, ambiguous or off-domain legacy link remains unavailable. */ }
  });
  return result;
}

const SIZE_LABELS = [
  "Size",
  "Pack size",
  "Capacity",
  "Weight",
  "Length",
  "Option",
];

const COLOR_LABELS = [
  "Colour",
  "Flavour",
  "Style",
  "Material",
  "Option",
];

// Called with the product loaded from the database.
// Never pass customer-submitted sourcing information here.
function snapshotProductSourcing(product) {
  return {
    ...(product?.partnerListing ? { partnerListing: product.partnerListing } : {}),
    meeshoProductLink: safeMeeshoLink(
      product?.meeshoProductLink
    ),

    sizeLabel: SIZE_LABELS.includes(
      product?.optionLabels?.size
    )
      ? product.optionLabels.size
      : "Size",

    colorLabel: COLOR_LABELS.includes(
      product?.optionLabels?.color
    )
      ? product.optionLabels.color
      : "Colour",
  };
}

// Add private sourcing information only to an admin response.
async function withAdminSourcing(order, response, user) {
  if (
    !user ||
    user.role !== "admin" ||
    user.isActive === false
  ) {
    throw Object.assign(
      new Error("Administrator access is required."),
      { status: 403 }
    );
  }

  let raw =
    typeof order.toObject === "function"
      ? order.toObject({ transform: false })
      : order;

  // Status updates may return an order without private fields.
  // Reload those fields only after checking admin access.
  if (
    typeof order.isSelected === "function" &&
    !order.isSelected("items.sourcing")
  ) {
    raw = await Order.findById(order._id)
      .select("items.product items.brand items.sku items.selectedSize items.selectedColor +items.sourcing +items.marketplace")
      .lean();

    if (!raw) {
      throw Object.assign(
        new Error("Order not found."),
        { status: 404 }
      );
    }
  }

  const items = raw.items || [];
  const purchases = new Map();
  if (items.some(i => i.sourcing?.manualRetail)) {
    const lines = await Line.find({ order: raw._id }).lean();
    for (const { line, view } of await decisions(lines, user._id))
      purchases.set(line.index, view);
  }

  // Only older items without a snapshot use the current product.
  // An explicitly empty snapshot must remain empty.
  const ids = [
    ...new Set(
      items
        .filter((item) => item.sourcing == null)
        .map((item) =>
          String(item.product?._id || item.product)
        )
        .filter((id) =>
          mongoose.isObjectIdOrHexString(id)
        )
    ),
  ];

  const products = ids.length
    ? await Product.find({
        _id: { $in: ids },
      })
        .select("_id brand sku optionLabels +supplier +meeshoProductLink +partnerListing +partnerArchived +marketplaceAccount")
        .lean()
    : [];

  const legacy = await legacyReferences(products, items);
  const current = new Map(
    products.map((product) => [
      String(product._id),
      product,
    ])
  );

  return {
    ...response,

    items: response.items.map((item, index) => {
      const original = items[index];

      if (
        !original ||
        String(
          original.product?._id || original.product
        ) !== item.productId
      ) {
        throw new Error(
          "Order item sourcing could not be matched."
        );
      }

      const hasSnapshot = original.sourcing != null;
      const product = !hasSnapshot && current.get(item.productId);

      const sourcingProduct = hasSnapshot
        ? {
            meeshoProductLink:
              original.sourcing.meeshoProductLink,

            optionLabels: {
              size: original.sourcing.sizeLabel,
              color: original.sourcing.colorLabel,
            },
          }
        : product;

      const sourcing = snapshotProductSourcing(sourcingProduct);
      const managed = original.sourcing?.manualRetail;
      const purchase = managed ? purchases.get(index) || {
        purchaseState: "Waiting for fulfilment checks",
        canClaim: false, canRelease: false, allowedStatuses: [],
        sourceUrl: null, deliveryText: "",
      } : null;
      const reference = !managed && !original.marketplace && !original.sourcing?.partnerListing &&
        !product?.marketplaceAccount && !product?.partnerListing &&
        (!product?.brand || !original.brand || product.brand === original.brand);
      return {
        ...item,
        sourcing: {
          sizeLabel: sourcing.sizeLabel,
          colorLabel: sourcing.colorLabel,
          meeshoProductLink: reference ? referenceLink(sourcing.meeshoProductLink)
            : purchase?.sourceUrl || legacy.get(index) || "",
          ...(purchase ? { purchase } : {}),

          source: hasSnapshot
            ? "snapshot"
            : product
              ? "current-product"
              : "unavailable",
        },
      };
    }),
  };
}

module.exports = {
  snapshotProductSourcing,
  withAdminSourcing,
};