"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { sections, layout, activeLayout } = require("../utils/promotionLayout");

test("layout has independent device order, server time boundaries and permanent shopping recovery", () => {
  const desktop = sections.map(id => ({ id, enabled: true }));
  const mobile = [...desktop].reverse().map(row => ({ ...row }));
  mobile.find(row => row.id === "featured").enabled = false;
  mobile.find(row => row.id === "brands").startsAt = "2031-03-01T09:00:00+05:30";
  mobile.find(row => row.id === "women").endsAt = "2031-03-01T09:00:00+05:30";
  const saved = layout({ revision: 0, mobile, desktop });
  const active = activeLayout(saved, new Date("2031-03-01T03:30:00Z"));
  assert.deepEqual(active.desktop, sections);
  assert.deepEqual(active.mobile, ["need", "brands", "accessories", "men", "featured"]);
  assert.equal(activeLayout(null), undefined);
  assert.throws(() => layout({ revision: 1, mobile: [...mobile, mobile[0]], desktop }));
  assert.throws(() => layout({ revision: 1, mobile: mobile.slice(1), desktop }));
  assert.throws(() => layout({ revision: 1, mobile, desktop: desktop.map(() => desktop[0]) }));
});
