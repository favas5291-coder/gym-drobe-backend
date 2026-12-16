"use strict";

// The brand importer cannot see ordinary products leaving the store. Observe
// these separately. A stock count alone never establishes purchase eligibility.
const Product = require("../../models/Product");
const total = condition => ({ $sum: { $cond: [condition, 1, 0] } });

async function snapshot(now) {
  const active = { $eq: ["$isActive", true] };
  const archived = { $and: [
    { $eq: ["$isActive", false] }, { $eq: ["$partnerArchived", true] },
  ] };
  // The timestamp is the last edit. It is not proof of when or by whom
  // a visibility decision was made. No product or account data is logged.
  const recent = { $and: [{ $gte: ["$updatedAt", new Date(+now - 3600000)] },
    { $lte: ["$updatedAt", now] }] };
  const [metrics] = await Product.aggregate([
    { $match: { catalogueOnly: { $ne: true }, partnerListing: null,
      marketplaceAccount: null, marketplaceListing: null } },
    { $group: { _id: null, records: { $sum: 1 }, active: total(active),
      activeWithStock: total({ $and: [active, { $isNumber: "$stock" }, { $gt: ["$stock", 0] }] }),
      archived: total(archived), recentlyEditedArchives: total({ $and: [archived, recent] }) } },
    { $project: { _id: 0 } },
  ]).option({ maxTimeMS: 3000 });
  return { at: now, ...(metrics || { records: 0, active: 0, activeWithStock: 0,
    archived: 0, recentlyEditedArchives: 0 }) };
}

function note(previous, current) {
  if (!previous?.at || !current || previous.at >= current.at) return;
  const keys = ["active", "activeWithStock", "archived"];
  if (keys.some(k => !Number.isSafeInteger(previous[k]) || !Number.isSafeInteger(current[k]))) return;
  if (keys.every(k => previous[k] === current[k])) return;
  const review = current.active < previous.active || current.activeWithStock < previous.activeWithStock ||
    current.archived > previous.archived;
  const transition = k => previous[k] + " → " + current[k];
  return {
    key: ["manual-visibility", +previous.at, ...keys.map(k => current[k])],
    at: current.at, existingAlert: true, severity: review ? "review" : "info",
    title: "Manual product availability changed", path: "/admin/products",
    body: "Active listings " + transition("active") + " · Active with reported stock " +
      transition("activeWithStock") + " · Marked archived " + transition("archived") +
      ". Review visibility, stock and supplier settings in Products. Existing publishing decisions stay in place.",
  };
}

module.exports = { snapshot, note };
