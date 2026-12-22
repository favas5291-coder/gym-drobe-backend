"use strict";

const { check } = require("./brandPromotions");
const sections = ["featured", "women", "men", "accessories", "brands", "need"];

function parseTime(value) {
  if (!value) return null;
  check(typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)), "Check the schedule and time zone.");
  return new Date(value).toISOString();
}

function screenLayout(values) {
  check(Array.isArray(values) && values.length === sections.length &&
    sections.every(id => values.some(item => item?.id === id)), "Include every homepage section once.");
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
  return { mobile: screenLayout(body.mobile), desktop: screenLayout(body.desktop) };
}

// Exclude future sections, private schedule details and administrator history.
function activeLayout(saved, now = new Date()) {
  if (!saved?.desktop || !saved?.mobile) return undefined;
  const at = now.toISOString();
  const visible = rows => rows.filter(row => row.enabled &&
    (!row.startsAt || row.startsAt <= at) && (!row.endsAt || row.endsAt > at)).map(row => row.id);
  return { desktop: visible(saved.desktop), mobile: visible(saved.mobile) };
}

module.exports = { sections, layout, activeLayout };
