"use strict";

const { day, startOf } = require("./ledger");

// Like-for-like elapsed IST time, capped at the end of a shorter month.
// Calendar boundaries also avoid shifting January 1 across a leap year.
function previousWindow(period, now) {
  const current = startOf(period, now);
  const since = startOf(period, +current - 1);
  const elapsed = +now - +current;
  return { since, until: new Date(Math.min(+current, +since + elapsed)) };
}

// A missed run during downtime can be recovered until the next scheduled
// report. The filter covers order creation through 21:00. The computation
// timestamp remains separate, since late receipts can change those orders.
function briefingWindow(now) {
  const boundary = +startOf("today", now) + 21 * 3600000;
  const until = new Date(boundary > +now ? boundary - day : boundary);
  return { since: startOf("today", until), until, next: new Date(+until + day) };
}

const nameOf = (value) => typeof value === "string"
  ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().replace(/\s+/g, " ").slice(0, 160)
  : "";

function leaders() {
  const brands = new Map();
  const products = new Map();
  const suppliers = new Map();
  // Do not emit a partial ranking if identities or quantities are missing.
  let completeBrands = true, completeProducts = true, completeSuppliers = true;
  function add(map, key, name, units) {
    if (!name || !key || !Number.isSafeInteger(units) || units < 0) return null;
    let seller = map.get(key);
    if (!seller) {
      if (map.size >= 100000) return null;
      seller = { name, units: 0, orders: 0 };
      map.set(key, seller);
    }
    if (!Number.isSafeInteger(seller.units + units)) return null;
    seller.units += units;
    return seller;
  }
  function consume(entry, items) {
    // Count only fully paid orders without returns, refunds or cancellations.
    const negative = Number.isSafeInteger(entry.realizedContribution) &&
      entry.realizedContribution < 0;
    if (!entry.paid && !negative) return;
    const orderBrands = new Set(), orderProducts = new Set();
    if (!items?.length) completeBrands = completeProducts = false;
    for (const item of items || []) {
      const name = nameOf(item.name);
      const brand = nameOf(item.brand);
      const units = !entry.paid ? 0 : item.quantity > 0 ? item.quantity : null;
      const b = add(brands, brand.toLowerCase(), brand, units);
      const p = add(products, String(item.product || ""), name, units);
      if (!b) completeBrands = false;
      if (!p) completeProducts = false;
      orderBrands.add(b);
      orderProducts.add(p);
    }
    // A negative basket with several brands cannot be attributed to one.
    if (negative) {
      const supplierIds = new Set((items || []).map(i => String(i.sourcing?.supplier || "")));
      if (!supplierIds.size || Array.from(supplierIds).some(id => !/^[0-9a-f]{24}$/.test(id))) {
        completeSuppliers = false;
      } else if (supplierIds.size === 1) {
        const [id] = supplierIds;
        const supplier = add(suppliers, id, id, 0);
        if (supplier) supplier.orders++;
        else completeSuppliers = false;
      }
      if (orderBrands.size === 1 && !orderBrands.has(null)) [...orderBrands][0].orders++;
      if (orderProducts.size === 1 && !orderProducts.has(null)) [...orderProducts][0].orders++;
    }
  }
  function winner(groups, key) {
    let best = null;
    for (const item of groups.values()) {
      if (item[key] > 0 && (!best || item[key] > best[key] ||
          (item[key] === best[key] && item.name < best.name)))
        best = { name: item.name, [key]: item[key] };
    }
    return best;
  }
  return {
    consume,
    // Internal only. Resolve the business name before serializing the result.
    supplier: () => {
      const best = completeSuppliers ? winner(suppliers, "orders") : null;
      return best ? { id: best.name, orders: best.orders } : null;
    },
    result: () => ({
      topBrand: completeBrands ? winner(brands, "units") : null,
      topProduct: completeProducts ? winner(products, "units") : null,
      lossBrand: completeBrands ? winner(brands, "orders") : null,
      lossProduct: completeProducts ? winner(products, "orders") : null,
    }),
  };
}

function priorities(counts) {
  const tasks = [];
  if (counts.paymentMismatch) tasks.push("Reconcile mismatched customer payments before dispatch.");
  if (counts.awaitingConfirmation) tasks.push("Verify supplier orders before submitting a repeat purchase.");
  if (counts.refundOpen) tasks.push("Review open refunds and verify their provider status.");
  if (counts.negativeContribution) tasks.push("Check supplier costs and margins on loss-making orders or forecasts.");
  if (counts.caseReopened) tasks.push("Review recurring incidents with the assigned department leads.");
  if (counts.recovery?.missingMRP) tasks.push("Review the missing variants and connect one verified MRP list per brand.");
  else if (counts.recovery?.withStock) tasks.push("Check stocked listings with ordering restrictions.");
  if (counts.unresolvedCosts) tasks.push("Record missing supplier invoices, delivery charges and fees.");
  if (counts.serverErrors) tasks.push("Investigate server errors in catalogue requests.");
  if (counts.checks === 0) tasks.push("Check the supervisor schedule. No checks were recorded.");
  if (counts.attention && !tasks.length) tasks.push("Review flagged entries in the order ledger.");
  return tasks;
}

module.exports = { nameOf, previousWindow, briefingWindow, leaders, priorities };
