"use strict";

// An old inactive product is ambiguous. Only a worker-recorded interruption
// can be resumed after a previous sale. Admin actions always take precedence.
function protectedListing(row, product) {
  return Boolean(
    row.discontinued ||
    row.overrides?.unpublish ||
    product?.partnerArchived ||
    (row.applied?.everPublished &&
      !product?.isActive &&
      !["blocked", "approved"].includes(row.publicationState)),
  );
}
function decide(row, product, source, job, reason) {
  if (protectedListing(row, product))
    return { active: false, state: "protected" };
  if (row.publicationHold && row.publicationState === "excluded")
    return { active: false, state: "excluded" };
  if (reason) return { active: false, state: "blocked" };
  if (product.isActive) return { active: true, state: "published" };
  if (row.publicationHold)
    return {
      active: false,
      state: row.publicationState === "excluded" ? "excluded" : "approval",
    };
  const granted = source.autoPublish || job.mode === "publish";
  return granted
    ? { active: true, state: "published" }
    : { active: false, state: "approval" };
}
function selection(rows, keys, release) {
  const groups = { approved: [], excluded: [], waiting: [], held: [] };
  for (const row of rows) {
    if (row.published || row.protected) continue;
    if (keys.has(row.key)) groups.approved.push(row.listingId);
    else if (
      release &&
      row.issues.length &&
      row.publicationState !== "excluded"
    )
      groups.waiting.push(row.listingId);
    else if (row.issues.length && row.publicationState !== "excluded")
      groups.held.push(row.listingId);
    else groups.excluded.push(row.listingId);
  }
  return groups;
}

const nameKey = (name) =>
  String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
function reviewMatches(rows, products) {
  const known = new Set(rows.map((r) => nameKey(r.name)));
  const counts = new Map();
  for (const p of products)
    counts.set(nameKey(p.name), (counts.get(nameKey(p.name)) || 0) + 1);
  return products.flatMap((p) => {
    const key = nameKey(p.name);
    const reason =
      counts.get(key) > 1 || known.has(key)
        ? "Same name on another listing. Compare colours, sizes and audience before linking."
        : "Manual listing outside the connected catalogue. Check its brand before making changes.";
    return [{ name: p.name, id: String(p._id), reason }];
  });
}
async function catalogueAlerts(source, rows) {
  const brand = String(
    source.brand || rows[0]?.brand || source.name || "",
  ).trim();
  if (!brand) return [];
  const products = await require("../../models/Product")
    .find({
      brand: {
        $regex: "^" + brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
        $options: "i",
      },
      isActive: true,
      partnerListing: null,
    })
    .select("name")
    .limit(100)
    .lean();
  return reviewMatches(rows, products);
}
module.exports = {
  protectedListing,
  decide,
  selection,
  reviewMatches,
  catalogueAlerts,
};
