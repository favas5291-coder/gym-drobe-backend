"use strict";

// Existing suppliers accept a single street line. Include new postal fields at
// the delivery boundary only, leaving the original customer snapshot intact.
function deliveryLine(address = {}) {
  const street = address?.addressLine || "";
  if (!street) return "";
  const key = value => String(value || "").trim().toLowerCase();
  const seen = new Set([address.city, address.state, ...street.split(",")].map(key));
  const parts = [street];
  for (const detail of [address.locality, address.district]) {
    if (key(detail) && !seen.has(key(detail))) {
      parts.push(detail.trim());
      seen.add(key(detail));
    }
  }
  return parts.join(", ");
}

function marketplaceAddress(address) {
  return {
    fullName: address?.fullName || "",
    addressLine: deliveryLine(address),
    city: address?.city || "",
    state: address?.state || "",
    pincode: address?.pincode || "",
    phone: address?.phone || "",
  };
}

module.exports = { deliveryLine, marketplaceAddress };
