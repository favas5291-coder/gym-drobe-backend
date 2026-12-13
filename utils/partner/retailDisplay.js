"use strict";
const { quote, restrictedPrice } = require("./pricing");

// Explicit owner policy for displaying retail prices while ordering is
// suspended. No MRP exemption, sale permission or supplier agreement.
const approvedOrigins = new Set(["https://coitonic.com"]);

function commitment({source, row, raw, prices, pricingDetails, mrpVerified, reason, until}) {
  const now = Date.now();
  if (!(until > now) || !source.syncPrice || source.paused || source.awaitingPublication ||
      !source.dispatchConfirmed || raw.fulfillmentReady !== true || row.overrides?.unpublish ||
      row.publicationHold || raw.publicationRestricted || raw.discontinued ||
      !["Stock verification pending.", "A verified MRP is missing.",
        "Connect an authoritative inventory feed.",
        "Confirm single-unit fulfilment or connect a quantity feed."].includes(reason) ||
      raw.pageMrp?.conflicts?.length || prices.length !== pricingDetails?.length ||
      pricingDetails.some((d,i) => d.sellingPaise !== prices[i].customerUnitAmount ||
        (d.profitPaise != null && d.profitPaise <= 0))) return;

  // For a missing ceiling require both an approved display policy and
  // independent, current page confirmation of every Shopify variant.
  if (!mrpVerified) {
    if (!approvedOrigins.has(source.origin) || !source.autoPublish || !source.releaseWhenReady ||
        source.platform !== "shopify" || source.priceMode !== "smart99" ||
        source.pricingBasis === "supplierCost" || row.overrides?.price != null ||
        raw.pageMrp?.version !== 2 || !require("./pageMrp").corroborated(raw, source, now)) return;
    until = Math.min(until,raw.pageMrp.expires);
    for (const [i,v] of raw.variants.entries()) {
      if (restrictedPrice(raw,v) || quote({sourcePrice:v.sourcePrice, currency:raw.currency,
          priceMode:"smart99"}).sellingPaise !== prices[i].customerUnitAmount) return;
    }
  }
  return until;
}

module.exports = { commitment };
