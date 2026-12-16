"use strict";

const { authorized } = require("./storeVisibility");

// Hints are best effort and local to a combined API/worker instance. A
// public GET never schedules an import or controls a supplier URL.
function createPriorities() {
  const recent = new Map();
  function note(product, now = Date.now()) {
    if (!product?.catalogueOnly || product.previewStatus?.expires > now ||
        !/^[a-f0-9]{24}$/i.test(String(product._id))) return;
    const id = String(product._id);
    if (recent.get(id) > now) return;
    recent.delete(id);
    if (recent.size >= 100) recent.delete(recent.keys().next().value);
    recent.set(id, now + 15 * 60000);
  }

  async function prioritize(source, job, data, Listing, now = Date.now()) {
    if (!recent.size || !data.next || data.discoveryMethod !== "sitemap" ||
        job.mode !== "sync" || job.existingOnly || job.remaining || job.activeOnly ||
        source.paused || source.awaitingPublication || !source.syncStock ||
        source.platform !== "shopify" || !authorized(source)) return;
    for (const [id, until] of recent) if (until <= now) recent.delete(id);
    if (!recent.size) return;
    try {
      const state = JSON.parse(data.next);
      if (state.maps?.length || !Array.isArray(state.pages) || state.pages.length < 3) return;
      const rows = await Listing.find({
        connection: source._id, product: { $in: [...recent.keys()] },
        publicationState: "blocked", publicationHold: { $ne: true },
        discontinued: { $ne: true }, "overrides.unpublish": { $ne: true },
      }).select("product canonical").limit(100).maxTimeMS(500).lean();
      const links = new Map(rows.map(row => [String(row.product), row.canonical]));
      for (const id of recent.keys()) {
        if (!links.has(id)) continue;
        const index = state.pages.indexOf(links.get(id));
        // The first slot always follows the ordinary queue, even on a
        // slow source. Only move one existing URL per checkpoint.
        if (index < 0) continue;
        recent.delete(id);
        if (index <= 1) break;
        state.pages.splice(1, 0, state.pages.splice(index, 1)[0]);
        data.next = JSON.stringify(state);
        break;
      }
    } catch {
      // A failed optional lookup cannot invalidate a supplier checkpoint.
      console.warn("Deferred preview priority lookup. Keeping catalogue order.");
    }
  }
  return { note, prioritize };
}
module.exports = { ...createPriorities(), createPriorities };
