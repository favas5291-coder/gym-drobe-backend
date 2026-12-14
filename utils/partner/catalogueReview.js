"use strict";
// Store-local, advisory only. Train a nearest-neighbour text classifier on
// published product titles. No customer data, language models or network calls.
function terms(name) {
  return [
    ...new Set(
      String(name || "")
        .slice(0, 180)
        .toLowerCase()
        .replace(/t[\s-]?shirts?/g, "tshirt")
        .match(/[a-z]{3,}/g) || [],
    ),
  ]
    .filter(
      (t) =>
        ![
          "the",
          "and",
          "for",
          "men",
          "women",
          "white",
          "black",
          "grey",
          "blue",
          "red",
          "green",
          "navy",
          "pink",
        ].includes(t),
    )
    .slice(0, 12);
}
function classifier(examples) {
  const index = new Map(),
    seen = new Set();
  for (const { name, category } of examples) {
    const words = terms(name);
    if (!words.length || !category || category.length > 100) continue;
    const k = JSON.stringify([words, category]);
    if (seen.has(k)) continue;
    seen.add(k);
    const vector = { words, category };
    for (const word of words) {
      if (!index.has(word)) index.set(word, []);
      index.get(word).push(vector);
    }
  }
  return (title) => {
    const query = terms(title);
    const hits = new Map();
    for (const word of query) {
      const matches = index.get(word) || [];
      if (matches.length > 400) continue;
      for (const item of matches) hits.set(item, (hits.get(item) || 0) + 1);
    }
    const top = [...hits]
      .filter(([, n]) => n >= 2)
      .map(([example, n]) => ({
        category: example.category,
        score: n / Math.sqrt(query.length * example.words.length),
      }))
      .filter((r) => r.score >= 0.62)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    if (top.length >= 2 && top.every((x) => x.category === top[0].category))
      return top[0].category;
  };
}
function review(rows, examples) {
  const predict = classifier(examples),
    groups = new Map(),
    issues = [];
  const group = (r) => JSON.stringify([String(r.connection), r.category]);
  for (const r of rows) {
    if (!r.category || !Number.isSafeInteger(r.amount) || r.amount <= 0)
      continue;
    const key = group(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r.amount);
  }
  const bounds = new Map();
  for (const [key, values] of groups) {
    if (values.length < 10) continue;
    values.sort((a, b) => a - b);
    const quantile = (p) => values[Math.floor(p * (values.length - 1))];
    const lo = quantile(0.25),
      hi = quantile(0.75),
      pad = Math.max(3 * (hi - lo), quantile(0.5) * 0.65);
    bounds.set(key, [lo - pad, hi + pad]);
  }
  for (const r of rows) {
    const item = {
      name: String(r.name || "Product").slice(0, 150),
      brand: String(r.brand || "").slice(0, 90),
      connection: String(r.connection),
    };
    const range = bounds.get(group(r));
    if (
      range &&
      Number.isSafeInteger(r.amount) &&
      (r.amount < range[0] || r.amount > range[1])
    )
      issues.push({
        ...item,
        reason: "Unusual price for this brand and category",
        suggestion:
          "Compare the variant and pack size with the original listing.",
      });
    else if (!r.category || r.needsCategory) {
      const category = predict(r.name);
      issues.push({
        ...item,
        reason: "Category needs review",
        suggestion: category
          ? "Similar listings use " + category + ". Confirm the match."
          : "Check the brand category or configure a shared mapping.",
      });
    }
    if (issues.length === 40) break;
  }
  return { issues, scanned: rows.length, examples: examples.length };
}
module.exports = { review, classifier };
