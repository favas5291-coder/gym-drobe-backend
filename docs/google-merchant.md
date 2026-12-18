# Google free listings for India

These offline tools produce a private review file and an RSS 2.0 XML draft. They do not install a server route, upload a product, change inventory, create a schedule or enable marketing. Use Node 22 or newer from the backend repository. The optional snapshot script uses an existing approved read-only mongosh session. Keep private working files outside the repository and any public web root.

## 1. Check candidates

Use an authorized catalogue export in the shape returned by `scripts/merchant-snapshot.mongosh.js`. The script runs one read-only aggregation on the current database. For example, an operator with secure local authentication can run the following in a private shell after verifying which database and role are selected. Use your deployment's established connection options and select the intended database explicitly. The variable in this example contains a database name, never a secret.

```sh
umask 077
set -C
: "${PRIVATE_DIR:?select a private output directory}"
mongosh --quiet --norc "${GYMDROBE_READONLY_DATABASE:?select a database}" --file scripts/merchant-snapshot.mongosh.js > "$PRIVATE_DIR/snapshot.json"
node scripts/merchant-feed.cjs review "$PRIVATE_DIR/snapshot.json" "$PRIVATE_DIR/review.json"
```

The operator sets PRIVATE_DIR to an existing new private directory before running these examples. Use a new file name on each run. Review and build both require a snapshot captured within the previous 15 minutes. This is a local freshness guard. The review file can be reused against a new snapshot if the approved offer and policy values remain identical and authorization is still current.

The source query includes active, directly held and dispatched GymDrobe stock only, with delivery available. Partner imports, marketplace listings, supplier dispatch, catalogue previews and status-only stock need other checks at checkout and are excluded. The query projects limited product fields. It excludes customer, supplier, payment and purchase cost records. The review file lists candidate variants with positive counted stock. Its hold counts cover only products returned by the query. A fully excluded catalogue can yield zero candidates. In that case investigate inventory eligibility, never override the flags to force an export.

## 2. Verify before approval

In a private copy of the JSON review, leave offer and policy objects untouched. An authorized reviewer must do the following.

- Validate the offer link on mobile and desktop. Confirm that the specific size and colour are preselected, the item is orderable, the INR price includes tax, the customer can check out and the visible policy is accurate. Do not place an order during this check.
- Check the original copy and images, media rights, stock, delivery locations, cost, dispatch times and return rules. Check that the image is public and matches the selected colour. The tool performs URL checks only. Hold items that need regulated, bundle, multipack, AI-generated copy or other special attributes until those are supported.
- Set family to apparel for clothing and apparel accessories, or equipment for ordinary workout equipment. Enter condition as new, used or refurbished based on the record. Apparel requires a real size and colour, gender of male, female or unisex and age_group of newborn, infant, toddler, kids or adult. Never infer these from the brand or customer audience.
- Enter verified manufacturer identifiers as strings in gtin or mpn. This workflow deliberately holds items with neither. A valid checksum alone cannot prove an assigned GTIN. Never substitute an internal SKU or reuse a parent GTIN across variants.
- Only after all checks, set checkoutConfirmed, mediaRightsConfirmed and approved to true per eligible variant. Leave every other row unapproved. These flags document an operator's review, not an identity check. Protect the manifest with the same controls as other commercial approvals.
- In the India/INR Merchant Center account, verify the claimed website, serviceable areas, accurate shipping cost and delivery timelines, and approved return policy. This draft relies on those account-level settings. Hold items requiring overrides until those are implemented. Only then confirm indiaShippingAndReturnsVerified and pricesIncludeTaxVerified in the review file.

## 3. Generate a local draft

Capture a new snapshot before building and store it as fresh.json. Use the reviewed copy named approved.json.

```sh
node scripts/merchant-feed.cjs build "$PRIVATE_DIR/fresh.json" "$PRIVATE_DIR/draft.xml" "$PRIVATE_DIR/approved.json"
node --test tests/merchant-feed.test.js
```

The tool refuses duplicate IDs and barcodes, changed offers and policy fields, zero approved offers and overwriting an existing output. It escapes XML and sets ad exclusions for Shopping, Display and local inventory ads. Verify free listings only in account settings, including checking for linked active campaigns.

Before any real submission, validate the complete file in Merchant Center, reconcile against active listings and confirm an operator or integration can refresh or withdraw offers when prices and stock change. Google treats an RSS data source as a full file. Replacing an existing source with an incomplete draft can remove products. Never publish snapshots, approval files or fixture data. Discard stale XML. No automatic ingestion or stock refresh runs from this patch.

## Reference material

- [Google free listing attributes](https://support.google.com/merchants/answer/13889434?hl=en)
- [Google product data specification](https://support.google.com/merchants/answer/7052112?hl=en)
- [Google RSS 2.0 requirements](https://support.google.com/merchants/answer/14987622?hl=en)
- [Manufacturer identifiers](https://support.google.com/merchants/answer/6324461?hl=en)
- [Destination exclusions](https://support.google.com/merchants/answer/6324486?hl=en)
