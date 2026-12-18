# Marketplace listings for one invoicing supplier

This separate India apparel pilot reviews a private JSON manifest and can generate a local RSS draft. It does not send data, place orders, create accounts or contact suppliers. It does not modify the direct-stock workflow. An operator must verify all evidence. The script cross-checks the supplied records and cannot authenticate a seller, account or stock claim by itself.

## Account and catalogue scope

Use only a verified single-seller subaccount under a Google Marketplace multi-client account. Obtain its ID independently from the account owner. A dedicated subaccount contains a single seller's offers. Grouped multi-seller accounts use external_seller_id and require a different implementation. This pilot excludes that attribute and keeps internal seller IDs, account numbers, shipping proofs and stock counts out of the draft. Never combine sellers or upload a draft to the parent account.

Set up an India data source with free listings only, a claimed website, confirmed service areas, return terms and shipping rules for that seller. Disable any paid campaigns affecting the dataset. A quote for a single pincode cannot establish nationwide service or a universal shipping price. The RSS relies on the verified account settings for shipping and returns. Do not proceed if product-specific overrides are needed.

## Private input

Keep the private JSON, review evidence and any output outside source control. Use Node 22 or newer. Begin with a working copy of the private HOLD file or use the synthetic test fixture as a schema reference. Never submit fixture data.

1. Record the verified parent ID, subaccount ID, type single-seller, supplier's invoicing name and internal seller ID. Confirm each account field from the correct Merchant Center account. Keep one verified seller per file.
2. For each item confirm the exact product ID, colour, optional size selector, variant page link, title, description, brand and approved public HTTPS photo. Check that the link preselects the variant and matches the checkout. Record actual merchant size separately for one-size products without a size selector. Never assume a cap is one size without manufacturer evidence. Enter a valid gender, age group and condition based on the product record.
3. Provide a verified variant GTIN, or a genuine manufacturer part number when no GTIN was assigned. Internal SKUs are not a substitute. Confirm listing and image rights and approve the exact media URL. Hold bundles, multipacks, restricted products and offers requiring other special fields.
4. Recheck the seller, counted inventory, dispatch readiness and checkout. Record exact ISO timestamps with timezone. Both observations must be within 15 minutes at validation time. This is a pilot safety limit. Preview and uncounted stock must remain on hold.
5. Compare the single-unit price, currency, fees and final total with a fresh quote for the selected seller and variant. Use integer paise. Record the actual seller account shipping rule for the tested pincode. This pilot holds nonzero fees beyond item and shipping, unverified serviceability and orders with no available payment method. It allows prepaid-only offers. Do not create a real order to verify these fields.
6. Mark approved only after all checks. Change the file status to APPROVED_FOR_DRAFT last. Use the independently verified target account ID. An item failing any check stops the entire file.

## Local validation

```sh
node --test tests/merchant-seller.test.js
node scripts/merchant-seller.cjs check "$PRIVATE_INPUT" "$TARGET_SUBACCOUNT"
```

Checking writes no file. Only an authorized reviewer with a current approved manifest should generate a private draft.

```sh
node scripts/merchant-seller.cjs draft "$PRIVATE_INPUT" "$TARGET_SUBACCOUNT" "$PRIVATE_DRAFT_PATH"
```

The draft command refuses to overwrite a file. It does not connect to Google. Keep the XML associated with its intended account, recheck its age, and reconcile all items before any submission. A stale draft may show sold-out inventory. Replacing a complete source with a partial draft can remove other offers.

## Google references

- [Marketplace setup](https://support.google.com/merchants/answer/6363319?hl=en-IN)
- [Account structures](https://support.google.com/merchants/answer/14228975?hl=en)
- [External seller ID for multi-seller accounts](https://support.google.com/merchants/answer/11537846)
- [Free listing attributes](https://support.google.com/merchants/answer/13889434?hl=en)
- [Google RSS data sources](https://support.google.com/merchants/answer/14987622?hl=en)
