"use strict";
const { quote, restrictedPrice } = require("./pricing");

// Explicit owner policy for displaying retail prices while ordering is
// suspended. No MRP exemption, sale permission or supplier agreement.
const { authorized } = require("./storeVisibility");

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
  // current, corroborated evidence for every Shopify variant.
  if (!mrpVerified) {
    if (!authorized(source) || !source.autoPublish || !source.releaseWhenReady ||
        source.platform !== "shopify" || source.priceMode !== "smart99" ||
        source.pricingBasis === "supplierCost" || row.overrides?.price != null) return;
    const {usable,matchesFingerprint,corroborated}=require("./pageMrp");
    const proof=raw.offerProof;
    if (raw.pageMrp?.version === 2 && corroborated(raw,source,now))
      until = Math.min(until,raw.pageMrp.expires);
    else if (raw.sitemapProduct && Number.isSafeInteger(proof?.checkedAt) &&
      proof.checkedAt<=now && now-proof.checkedAt<900000 && usable(raw,source) &&
      matchesFingerprint(raw, proof.key))
      until = Math.min(until,proof.checkedAt+900000);
    else return;
    for (const [i,v] of raw.variants.entries()) {
      if (restrictedPrice(raw,v) || quote({sourcePrice:v.sourcePrice, currency:raw.currency,
          priceMode:"smart99"}).sellingPaise !== prices[i].customerUnitAmount) return;
    }
  }
  return until;
}

module.exports = { commitment };
