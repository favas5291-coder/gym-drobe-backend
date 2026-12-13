"use strict";
// Local online anomaly detection. Learn the usual in-stock share and median
// source price for a stable set of options. Never infer a price or stock value.
function sample(old, x, floor) {
  if (!old) return { n: 1, mean: x, variance: 0, unusual: false };
  const d = x - old.mean;
  const a = 1 / Math.min(24, old.n + 1);
  return {
    n: Math.min(24, old.n + 1),
    mean: old.mean + a * d,
    variance: (1 - a) * (old.variance + a * d * d),
    unusual: old.n >= 5 && Math.abs(d) >= Math.max(floor, 4 * Math.sqrt(old.variance)),
  };
}
function observe(row, source, job, events) {
  const variants = row.source?.variants || [];
  if (!variants.length) return;
  const key = require("node:crypto").createHash("sha256").update(JSON.stringify(
    variants.map(v => [v.id || v.sku, v.color, v.size]).sort()
  )).digest("hex");
  const baseline = row.baseline?.key === key ? row.baseline : { key };
  const next = { ...baseline };
  function learn(metric, value, floor, label) {
    const result = sample(baseline[metric], value, floor);
    if (result.unusual && !baseline[metric]?.unusual) events.push({
      connection: source._id, job: job._id, listing: row._id,
      type: metric + "-anomaly",
      message: String(row.source.name || "Product").slice(0,160) + " · Unusual change in " + label + ". Check the source.",
    });
    next[metric] = result;
  }
  const stock = row.inventory;
  if (source.syncStock && ["in","out","partial"].includes(stock?.state) && stock.options?.length === variants.length)
    learn("stock", stock.options.filter(v => v.count !== 0 && (v.count > 0 || v.available)).length / variants.length, .4, "available options");
  const prices = row.pricingDetails?.map(d => d.sourcePaise).sort((a,b)=>a-b);
  if (source.syncPrice && prices?.length === variants.length && prices.every(x => Number.isSafeInteger(x) && x > 0))
    learn("price", prices[Math.floor(prices.length / 2)], (baseline.price?.mean || 0) * .2, "brand price");
  if (JSON.stringify(next) !== JSON.stringify(row.baseline)) row.baseline = next;
}
module.exports = { observe };
