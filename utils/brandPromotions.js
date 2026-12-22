"use strict";

const PLACEMENTS = ["home", "category", "brand", "search"];
const idPattern = /^[0-9a-f]{24}$/i;

function check(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status, publicReason: true });
}

function field(value, max, label) {
  if (value == null) return "";
  check(typeof value === "string" && value.trim().length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value), "Invalid " + label + ".");
  return value.trim();
}

function media(value) {
  const src = field(value, 1500, "media link");
  if (!src) return "";
  check(!/[\s\\]/.test(src) && /^(?:https:\/\/[^/]|\/(?!\/))/i.test(src),
    "Choose an HTTPS asset or a site image.");
  let parsed;
  try { parsed = new URL(src, "https://www.gymdrobe.com"); }
  catch { check(false, "Invalid media link."); }
  check(parsed.protocol === "https:" && !parsed.username && !parsed.password,
    "Use a public asset without credentials.");
  return src;
}

function instant(value) {
  if (value == null || value === "") return null;
  check(typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/i.test(value) &&
    Number.isFinite(Date.parse(value)), "Use a date and time with its time zone.");
  return new Date(value);
}

// Explicit allowlist. A write cannot set state, approval, metrics or admin identity.
function draft(body) {
  check(body && typeof body === "object", "Campaign details are required.");
  const out = {};
  for (const [key, max] of Object.entries({
    name: 100, kind: 80, brand: 100, headline: 100, cta: 40, description: 300, category: 100,
  })) out[key] = field(body[key], max, key);
  check(out.name && out.brand, "Choose a brand and campaign name.");
  for (const key of ["image", "mobileImage", "logo", "video"]) out[key] = media(body[key]);
  check(body.sponsored == null || typeof body.sponsored === "boolean", "Invalid sponsorship.");
  out.sponsored = body.sponsored === true || /sponsor|paid[-_ ]?placement/i.test(out.kind);
  out.priority = body.priority ?? 0;
  check(Number.isInteger(out.priority) && out.priority >= 0 && out.priority <= 100,
    "Priority must be a whole number between 0 and 100.");
  const slots = body.placements ?? [];
  check(Array.isArray(slots) && slots.length <= PLACEMENTS.length &&
    slots.every(p => PLACEMENTS.includes(p)), "Invalid promotion placement.");
  out.placements = [...new Set(slots)];
  const ids = body.productIds ?? [];
  check(Array.isArray(ids) && ids.length <= 100 &&
    ids.every(id => typeof id === "string" && idPattern.test(id)), "Choose up to 100 products.");
  out.productIds = [...new Set(ids.map(id => id.toLowerCase()))];
  out.startsAt = instant(body.startsAt);
  out.endsAt = instant(body.endsAt);
  check(!out.startsAt || !out.endsAt || out.endsAt > out.startsAt,
    "The end time must follow the start time.");
  return out;
}

function status(row, now = new Date()) {
  if (row.state === "draft" || row.state === "ended") return row.state;
  if (row.endsAt && row.endsAt <= now) return "expired";
  if (row.state === "paused") return "paused";
  if (row.state !== "published" || !row.startsAt || !row.endsAt) return "draft";
  return row.startsAt > now ? "scheduled" : "active";
}

function transition(row, action, now = new Date()) {
  const allowed = {
    publish: ["draft"], pause: ["scheduled", "active"],
    resume: ["paused"], end: ["scheduled", "active", "paused", "expired"],
  };
  check(Object.hasOwn(allowed, action) && allowed[action].includes(status(row, now)),
    "This campaign changed or the action is unavailable. Refresh and try again.", 409);
  if (action === "pause") return "paused";
  if (action === "end") return "ended";
  check(row.headline && row.cta && row.placements.length, "Add a headline, button and placement.");
  check(!row.placements.includes("category") || row.category, "Choose a category for category placement.");
  check(row.startsAt && row.endsAt && row.endsAt > row.startsAt && row.endsAt > now,
    "Set a valid campaign period ending in the future.");
  // Campaign copy is not a coupon. Price claims need a verified offer source.
  check(!/(?:%|₹|\d+\s+off\b|\b(?:rs\.?|inr|percent|cashback|free gift|coupon)\b)/i
    .test([row.headline, row.description, row.cta].join(" ")),
    "Use editorial copy. Product cards display the current verified prices and savings.");
  return "published";
}

function normal(value) {
  return String(value || "").trim().toLowerCase().replace(/[-_\s]+/g, " ");
}

function matches(row, { placement, q, category, brand }) {
  if (brand && normal(row.brand) !== normal(brand)) return false;
  if (placement === "brand" && !brand) return false;
  if (placement === "category" && (!category || !row.category)) return false;
  if (category && normal(category) !== normal(row.category)) return false;
  if (placement !== "search") return true;
  const words = normal(q).split(" ").filter(Boolean);
  const relevant = normal([row.brand, row.category, row.headline].join(" "));
  return words.length > 0 && words.every(word => relevant.includes(word));
}

function conflicts(row, all, now) {
  if (!row.startsAt || !row.endsAt || ["ended", "expired"].includes(status(row, now))) return [];
  return all.filter(other => String(other._id) !== String(row._id) &&
    other.state === "published" && other.endsAt > now &&
    other.startsAt < row.endsAt && row.startsAt < other.endsAt &&
    other.placements.some(slot => row.placements.includes(slot) &&
      (slot !== "brand" || normal(other.brand) === normal(row.brand)) &&
      (slot !== "category" || normal(other.category) === normal(row.category))))
    .map(other => other.name);
}

function publicCampaign(row, products) {
  const { _id, brand, kind, sponsored, headline, description, cta, image,
    mobileImage, logo, video, endsAt } = row;
  return { _id, brand, kind, sponsored, headline, description, cta, image,
    mobileImage, logo, video, endsAt, products };
}

module.exports = { PLACEMENTS, idPattern, check, field, draft, status, transition, matches,
  conflicts, publicCampaign };
