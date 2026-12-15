"use strict";
// Internal evidence and storefront selection deltas. Count actual option
// identities, including a loss and a gain on the same product. The first
// observation is a baseline, never a recovery. Do not retain prices here.
const { identities, orderable } = require("./variantLedger");
const { createHash } = require("node:crypto");
const tuple = v => JSON.stringify([v.size || "", v.color || ""]);
const token = key => createHash("sha256").update(key).digest("hex").slice(0, 32);

function measure(raw, prices, product) {
  const options = identities(raw);
  if (!options.length || options.length !== prices.length) return;
  const byOption = new Map(options.map(v => [tuple(v), token(v.key)]));
  if (byOption.size !== options.length || new Set(byOption.values()).size !== options.length) return;
  const ledger = new Map((product.availabilityOptions || []).map(v => [tuple(v), v]));
  const approved = new Set((product.variantPrices || []).map(tuple));
  const evidence = [], eligible = [];
  for (const option of prices) {
    const key = tuple(option), id = byOption.get(key);
    if (!id) return;
    if (Number.isSafeInteger(option.mrpUnitAmount) && option.mrpUnitAmount > 0) evidence.push(id);
    if (!orderable(product) || !approved.has(key)) continue;
    const slot = ledger.get(key);
    const quantity = option.color ? product.variants?.[option.color]?.[option.size || "default"] :
      option.size ? product.variants?.[option.size] : product.stock;
    if (ledger.size ? slot?.available && slot.remaining === 1 : quantity > 0) eligible.push(id);
  }
  return { evidence: evidence.sort(), eligible: eligible.sort() };
}

function changes(before, after) {
  if (!before || !after) return;
  const delta = (a, b) => {
    const known = new Set(b);
    return a.filter(v => !known.has(v)).length;
  };
  const values = { evidenceGained: delta(after.evidence, before.evidence),
    evidenceLost: delta(before.evidence, after.evidence),
    optionsEnabled: delta(after.eligible, before.eligible),
    optionsDisabled: delta(before.eligible, after.eligible) };
  if (Object.values(values).some(Boolean)) return values;
}
module.exports = { measure, changes };
