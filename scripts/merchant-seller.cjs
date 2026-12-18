"use strict";

// Offline India apparel pilot for one Marketplace MCA single-seller subaccount.
// No network calls or database access. Private account and checkout fields never enter RSS.
const { readFileSync, writeFileSync } = require("node:fs");
const { variantId, groupId, productLink, siteOrigin } = require("../utils/marketing/rules");

const SHOP = "https://www.gymdrobe.com";
const AGE_LIMIT = 15 * 60 * 1000;
const permit = (v, regex) => typeof v === "string" && regex.test(v);
const clean = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max &&
  v === v.trim() && v.isWellFormed() && !/[<>\u0000-\u001f\ufffe\uffff]/u.test(v);
const money = n => Number.isSafeInteger(n) && n >= 0;
const sameVariant = (item, proof) => item.productId === proof.productId &&
  item.sellerId === proof.sellerId && item.color === proof.color &&
  item.sizeSelection === proof.sizeSelection;
function fresh(timestamp, now) {
  const when = Date.parse(timestamp);
  return permit(timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/) &&
    when <= now && now - when <= AGE_LIMIT;
}
function validImage(value) {
  try {
    const url = new URL(value);
    return clean(value, 2000) && value === url.href && url.protocol === "https:" &&
      !url.username && !url.password && !url.hash && !url.port &&
      /^[a-z0-9.-]+\.[a-z]{2,63}$/i.test(url.hostname) &&
      !/\.(?:test|invalid|example|local|internal|localhost|onion)$/.test(url.hostname) &&
      [...url.searchParams].every(([k, v]) => /^(?:width|height|v|q|w|h)$/.test(k) && /^\d{1,16}$/.test(v));
  } catch { return false; }
}
function validGtin(v) {
  return permit(v, /^(?:\d{8}|\d{12,14})$/) && !/^0+$/.test(v) &&
    [...v].reverse().reduce((n,d,i) => n + Number(d) * (i % 2 ? 3 : 1), 0) % 10 === 0;
}

function check(file, target, now = Date.now()) {
  const issues = [];
  const requireProof = (ok, label) => { if (!ok) issues.push(label); };
  const account = file?.account ?? {};
  const items = file?.items;
  requireProof(file?.status === "APPROVED_FOR_DRAFT", "Private approval is on hold.");
  requireProof(permit(account.marketplaceMcaId, /^[1-9]\d*$/) && permit(account.subaccountId, /^[1-9]\d*$/) &&
    account.marketplaceMcaId !== account.subaccountId && account.subaccountType === "single-seller" &&
    account.verified === true, "Verify the Marketplace MCA and dedicated single-seller subaccount.");
  requireProof(target && target === account.subaccountId, "Confirm the intended subaccount ID independently.");
  requireProof(clean(account.invoicingSellerId, 100) && clean(account.invoicingSellerName, 200) &&
    account.supplierInvoicesCustomer === true, "Verify the invoicing supplier's identity.");
  requireProof(account.domainVerified === true && account.freeListingsOnlyVerified === true,
    "Verify the website claim and free-listings-only setup.");
  requireProof(account.indiaShippingZonesVerified === true && account.returnsPolicyVerified === true,
    "Verify supported India delivery zones, charges and returns in this seller account.");
  if (!Array.isArray(items) || !items.length) return [...issues, "Missing seller offers."];
  const ids = new Set(), barcodes = new Set();
  items.forEach((item, index) => {
    const need = (ok, label) => requireProof(ok, "Item " + (index + 1) + " — " + label);
    if (!item || typeof item !== "object") return need(false, "Missing offer.");
    const { inventory = {}, checkout = {}, shippingRule = {} } = item;
    need(item.approved === true && item.listingRights === true, "Review listing rights and approve the exact offer.");
    need(item.sellerId && item.sellerId === account.invoicingSellerId && item.subaccountId &&
      item.subaccountId === target, "Bind to the verified seller and target account.");
    const exact = permit(item.productId, /^[a-f0-9]{24}$/) && clean(item.color, 40) &&
      (item.sizeSelection === "" || clean(item.sizeSelection, 50));
    let id;
    try {
      if (exact && siteOrigin() === SHOP &&
          productLink(item.productId, item.sizeSelection || null, item.color) === item.link)
        id = variantId(item.productId, item.sizeSelection || null, item.color);
    } catch { /* Invalid storefront or option. */ }
    need(id && !ids.has(id), "Verify a unique product/size/colour and the exact GymDrobe URL.");
    ids.add(id);
    need(clean(item.title, 150) && clean(item.description, 5000) && clean(item.brand, 70),
      "Confirm title, description and brand.");
    need(clean(item.merchantSize, 100) && (!item.sizeSelection || item.merchantSize === item.sizeSelection) &&
      ["male","female","unisex"].includes(item.gender) &&
      ["newborn","infant","toddler","kids","adult"].includes(item.ageGroup) &&
      ["new","used","refurbished"].includes(item.condition), "Confirm actual size, age group, gender and condition.");
    need(item.mediaRights === true && item.imageVerified === true && validImage(item.imageUrl) &&
      item.imageUrl === item.approvedImageUrl, "Check the authorized public photo for this colour.");
    const hasGtin = validGtin(item.gtin);
    need((hasGtin && item.noGtinAssigned !== true && !barcodes.has(item.gtin.padStart(14, "0")) &&
      (item.mpn === "" || clean(item.mpn, 70))) ||
      (item.gtin === "" && item.noGtinAssigned === true && clean(item.mpn, 70)),
      "Supply a unique manufacturer GTIN or confirm none was assigned and supply the MPN.");
    if (hasGtin) barcodes.add(item.gtin.padStart(14, "0"));
    need(sameVariant(item, inventory) && inventory.confirmed === true && Number.isSafeInteger(inventory.quantity) &&
      inventory.quantity > 0 && fresh(inventory.checkedAt, now), "Refresh counted stock for the same supplier and variant.");
    need(inventory.fulfillmentReady === true && inventory.dispatchConfirmed === true,
      "Confirm fulfilment and dispatch.");
    need(sameVariant(item, checkout) && fresh(checkout.checkedAt, now) &&
      checkout.checkoutVerified === true && checkout.selectedLinkVerified === true,
      "Recheck seller, variant selection and checkout without placing an order.");
    need(checkout.postalLookupVerified === true && permit(checkout.pincode, /^[1-9]\d{5}$/) &&
      (checkout.prepaidAvailable === true || checkout.cashOnDelivery === true),
      "Verify postal serviceability and an available payment method.");
    need(item.taxInclusive === true && item.currency === "INR" && checkout.currency === item.currency &&
      money(item.pricePaise) && item.pricePaise > 0 && item.pricePaise === checkout.unitPaise,
      "Match tax-inclusive INR price against checkout.");
    need(money(checkout.shippingPaise) && checkout.extraFeesPaise === 0 && money(checkout.totalPaise) &&
      checkout.unitPaise + checkout.shippingPaise === checkout.totalPaise, "Reconcile shipping, fees and final one-unit total.");
    need(shippingRule.accountVerified === true && shippingRule.pincode === checkout.pincode &&
      shippingRule.currency === "INR" && shippingRule.shippingPaise === checkout.shippingPaise,
      "Match the tested pincode and delivery cost to the seller account's shipping rule.");
  });
  return issues;
}

function build(file, target, now = Date.now()) {
  const issues = check(file, target, now);
  if (issues.length) throw new Error("HOLD\n" + issues.join("\n"));
  const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const rows = file.items.map(item => {
    const fields = {
      id: variantId(item.productId, item.sizeSelection || null, item.color),
      item_group_id: groupId(item.productId), title: item.title, brand: item.brand,
      description: item.description, link: item.link, image_link: item.imageUrl,
      size: item.merchantSize, color: item.color, age_group: item.ageGroup, gender: item.gender,
      condition: item.condition, price: (item.pricePaise / 100).toFixed(2) + " INR", availability: "in_stock",
      ...(item.gtin ? { gtin: item.gtin } : {}), ...(item.mpn ? { mpn: item.mpn } : {}),
    };
    const tags = Object.entries(fields).map(([k,v]) => "<g:" + k + ">" + escape(v) + "</g:" + k + ">");
    for (const ad of ["Shopping_ads","Display_ads","Local_inventory_ads"])
      tags.push("<g:excluded_destination>" + ad + "</g:excluded_destination>");
    return "<item>" + tags.join("") + "</item>";
  });
  return '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">' +
    "<channel><title>GymDrobe</title><link>" + SHOP + "/</link><description>GymDrobe India</description>\n" +
    rows.join("\n") + "\n</channel></rss>\n";
}

if (require.main === module) {
  try {
    const [mode, path, target, output] = process.argv.slice(2);
    const input = JSON.parse(readFileSync(path, "utf8"));
    if (mode === "check" && !output) {
      const issues = check(input, target);
      if (issues.length) throw new Error("HOLD\n" + issues.join("\n"));
      console.log("Offline checks passed for the selected account. No output created.");
    } else if (mode === "draft" && target && output) {
      writeFileSync(output, build(input, target), { flag: "wx", mode: 0o600 });
    } else throw new Error("Use check INPUT [ACCOUNT] or draft INPUT ACCOUNT OUTPUT.");
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Invalid private JSON." : error.message);
    process.exitCode = 1;
  }
}
module.exports = { check, build };
