"use strict";

// Leads are routing responsibilities on existing workers. The authority
// to make changes stays with the corresponding domain service.
const roster = {
  supervision: ["Operations", "Operations director", "Reliability lead", ["Incident triage", "Lease recovery"]],
  research: ["Catalogue", "Catalogue lead", "Merchandising lead", ["Source discovery", "Identity matching"]],
  activation: ["GymDrobe Product Availability & Sales Recovery Department", "Sales activation lead", "Pricing lead",
    ["Official MRP verification", "Variant matching", "Publication recovery", "Checkout verification"]],
  pricing: ["Pricing and MRP", "Pricing lead", "Catalogue lead", ["Official evidence", "SKU matching", "Price validation"]],
  inventory: ["Inventory", "Inventory lead", "Reliability lead", ["Stock checks", "Reservation review"]],
  listing: ["Merchandising", "Merchandising lead", "Catalogue lead", ["Listing recovery", "Media checks"]],
  checkout: ["Checkout", "Checkout lead", "QA lead", ["Variant selection", "Checkout quotes"]],
  payments: ["Payments", "Payments lead", "Finance lead", ["Gateway checks", "Payment reconciliation"]],
  purchasing: ["Purchasing", "Fulfilment lead", "Finance lead", ["Order monitoring", "Receipt matching"]],
  delivery: ["Logistics", "Logistics lead", "Fulfilment lead", ["Delivery exceptions", "Tracking checks"]],
  support: ["Customer care", "Support lead", "Operations director", ["Ticket triage", "Order support"]],
  finance: ["Finance", "Finance lead", "Operations director", ["Settlement checks", "Expense reconciliation"]],
  performance: ["Engineering", "Reliability lead", "QA lead", ["Service monitoring", "Job recovery"]],
  security: ["Security", "Security lead", "Reliability lead", ["Access monitoring", "Privacy review"]],
  reminders: ["Retention", "Retention lead", "Support lead", ["Consent checks", "Reminder scheduling"]],
  quality: ["Quality assurance", "QA lead", "Reliability lead", ["Independent verification", "Regression checks"]],
  communications: ["Customer communications", "Customer communication manager", "Support lead", ["Consent and preferences", "Delivery retries"]],
  founder: ["Founder updates", "Founder personal assistant", "Reporting lead", ["Incident messages", "Executive digests"]],
  speed: ["Speed and reliability", "Performance and speed manager", "Reliability lead", ["Storefront checks", "Latency analysis"]],
  reporting: ["Reporting", "Reporting lead", "Finance lead", ["Daily briefing", "Outcome analysis"]],
};
function team(id) {
  const [department, lead, backup, specialists] = roster[id];
  return { department, lead, backup, specialists };
}
const ids = Object.keys(roster);

const catalogue = {
  mrp: ["activation", "Verified MRP missing", "Check the official product pages and match exact variants. Use one verified brand price list for gaps.", "pricing"],
  conflict: ["pricing", "Price conflict", "Resolve conflicting sources or a price above the approved ceiling.", "pricing"],
  stock: ["inventory", "Inventory requires verification", "Recheck stock from the connected source.", "inventory"],
  source: ["research", "Source verification incomplete", "Review the source response and the next permitted retry.", "importer"],
  dispatch: ["purchasing", "Fulfilment requires review", "Check the approved supplier and dispatch settings.", "purchasing"],
  identity: ["research", "Product matching or classification", "Review unmatched items and product categories.", "importer"],
  photo: ["listing", "Product photograph missing", "Check the gallery against the source.", "listing"],
  approval: ["listing", "Publication awaiting approval", "The owner can review the prepared catalogue and approve publication.", "importer"],
  other: ["listing", "Listing requires review", "Check the affected listings in the importer.", "importer"],
  delayed: ["inventory", "Source refresh overdue", "Check scan progress and the last complete stock and price refresh.", "inventory"],
  checkout: ["checkout", "Checkout verification pending", "Recheck the affected selection against the checkout quote.", "health"],
};
const leads = {
  uncertain: "purchasing", payments: "payments", security: "security", quality: "quality",
  urgent: "purchasing", support: "support", review: "purchasing", workers: "performance",
  stalled: "performance", api: "performance", reviews: "research", integrations: "research",
  recovery: "supervision", slow: "performance", delivery: "delivery",
  reminders: "reminders", reporting: "reporting",
  communications: "communications", founder: "founder", speed: "speed",
};
function hold(row) {
  const problem = row.problem || "";
  if (row.discontinued || row.overrides?.unpublish ||
    ["excluded", "protected"].includes(row.publicationState)) return;
  if (row.verificationError) return "source";
  if (row.publicationState === "approval") return "approval";
  if (row.publicationState === "published" && !row.mrpMissing) return;
  if (/ready for publication approval/i.test(problem)) return "approval";
  if (!row.product && /category|gender|identity|duplicate|existing editor|SKU/i.test(problem)) return "identity";
  if (/photograph|image|photo|media/i.test(problem)) return "photo";
  if (/disagree|ceiling|exceed|above.*MRP|conflict/i.test(problem)) return "conflict";
  if (/verified MRP is missing/i.test(problem)) return "mrp";
  if (/stock|inventory|quantity|single-unit/i.test(problem)) return "stock";
  if (/supplier|dispatch|delivery|commercial/i.test(problem)) return "dispatch";
  if (row.mrpMissing) return "mrp";
  if (problem || row.publicationState === "blocked") return "other";
}
const minute = 60000;
function transition(old, signal, now, verified = false) {
  const seen = Boolean(signal);
  const key = signal || old;
  const opened = !old || old.state === "resolved";
  const first = opened ? now : old.openedAt;
  const critical = ["uncertain", "payments", "quality", "checkout", "security", "urgent"].includes(key.code);
  const dueAt = opened ? new Date(+first + (critical ? 15 : key.code === "mrp" ? 1440 : 60) * minute) : old.dueAt;
  const { lead, backup } = team(key.role);
  const overdue = now >= dueAt;
  const same = !opened && old.signature === key.signature;
  const newObservation = seen && Boolean(signal.observedAt) && (!same || !old.observedAt || +signal.observedAt > +old.observedAt);
  const checks = (same ? old.checks || 0 : 0) + Number(newObservation);
  let state = opened ? "assigned" : "working";
  // Only a fully matched, current negative scan qualifies on the first
  // pass. Keep the normal two-observation escalation for other gaps.
  const { completeMissing, ...record } = key;
  if (key.code === "mrp" && signal?.observedAt && (completeMissing === true || checks >= 2))
    state = "evidence";
  if (["approval", "uncertain", "review", "identity", "conflict", "dispatch"].includes(key.code))
    state = "review";
  if (!seen) state = verified ? "resolved" : "verifying";
  const owner = !seen ? "QA lead" : overdue ? backup : lead;
  return {
    ...record,
    state, owner, checks, openedAt: first, dueAt, updatedAt: now,
    escalated: state !== "resolved" && (critical || overdue),
    lastSeen: seen ? now : old.lastSeen,
    observedAt: signal?.observedAt || (same ? old.observedAt : null),
    verifiedAt: state === "resolved" ? now : null,
    reopens: (old?.reopens || 0) + Number(seen && ["resolved","verifying"].includes(old?.state)),
    attempts: opened ? 0 : old.attempts || 0,
  };
}

module.exports = { team, ids, catalogue, leads, hold, transition };
