"use strict";
const { facts } = require("./privateCatalogue");

// Keep the two identities separate, including in the error path. A quarantined
// record is never a publication, a supplier order, or pricing evidence.
function capture(error, raw, source) {
  if (!/^(SKU reused by a different source product|Conflicting source identity and canonical URL|Review (?:conflicting|changed) Shopify)/.test(error?.message || ""))
    return null;
  try {
    const draft = facts(raw,source.origin);
    const result = {
      name:draft.facts.name, productId:draft.externalId, url:draft.url,
      variants:draft.options.map(({ id, sku, size, color, barcode }) => ({ id, sku, size, color, barcode })),
    };
    return Buffer.byteLength(JSON.stringify(result)) <= 64000 ? result : null;
  } catch { return null; }
}
module.exports = {capture};
