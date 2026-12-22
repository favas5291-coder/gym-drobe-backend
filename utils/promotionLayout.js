"use strict";

const { check } = require("./brandPromotions");
const core = ["featured", "women", "men", "accessories", "brands", "need"];

const sections = [...core, "new", "trending", "budget", "wellness", "play"];

function campaignStyle(value) {
  if (!value) return undefined;
  const { ribbon, palette, rotate } = value;
  check(typeof ribbon === "string" && ribbon.trim().length > 0 && ribbon.length <= 42 &&
    !/[<>\u0000-\u001f₹%]/.test(ribbon) && !/\b(discount|free|off|sale|in stock)\b/i.test(ribbon),
  "Choose a short editorial heading. Put offers in eligible campaigns.");
  check(["peach", "mint", "berry", "night"].includes(palette), "Choose a known campaign theme.");
  check(typeof rotate === "boolean", "Specify carousel rotation.");
  return { ribbon: ribbon.trim(), palette, rotate };
}

function parseTime(value) {
  if (!value) return null;
  check(typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)), "Check the schedule and time zone.");
  return new Date(value).toISOString();
}

function screenLayout(values) {
  // Older editors know about the six original shelves only.
  check(Array.isArray(values) && [core.length, sections.length].includes(values.length) &&
    (values.length === core.length ? core : sections).every(id => values.some(item => item?.id === id)),
  "Include every homepage section once.");
  return values.map(({ id, enabled, startsAt, endsAt }) => {
    check(typeof enabled === "boolean", "Choose which homepage sections are visible.");
    if (id === "featured") return { id, enabled: true, startsAt: null, endsAt: null };
    const start = parseTime(startsAt);
    const end = parseTime(endsAt);
    check(!start || !end || start < end, "Choose a later end time.");
    return { id, enabled, startsAt: start, endsAt: end };
  });
}

function layout(body) {
  check(Number.isSafeInteger(body?.revision) && body.revision >= 0, "Reload your homepage layout.");
  return { mobile: screenLayout(body.mobile), desktop: screenLayout(body.desktop),
    ...(body.style && { style: campaignStyle(body.style) }) };
}

// Exclude future sections, private schedule details and administrator history.
function activeLayout(saved, now = new Date()) {
  if (!saved?.desktop || !saved?.mobile) return undefined;
  const at = now.toISOString();
  const visible = rows => rows.filter(row => row.enabled &&
    (!row.startsAt || row.startsAt <= at) && (!row.endsAt || row.endsAt > at)).map(row => row.id);
  return { desktop: visible(saved.desktop), mobile: visible(saved.mobile),
    ...(saved.style && { style: campaignStyle(saved.style) }) };
}

module.exports = { sections, layout, activeLayout };
