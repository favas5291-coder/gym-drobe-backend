# Partner catalogue import

Use Admin → Automatic Brand Importer with an authorized origin and an active, verified supplier. The connection stores its supplier, markup, category mappings, currency and synchronization policy. Import history, row errors, rollback, approved artwork, product overrides and daily or weekly activity counts are available from that page.

## Source contract

The worker checks an explicitly configured feed or a link with rel="product-feed", then supported platform APIs, then a same-origin XML sitemap and Product JSON-LD. JSON feeds contain a products array and an optional next URL. Limit each page to 2,000 records and 3 MB. CSV accepts a header and quoted cells, including JSON arrays for images and variants. XML accepts product/item records and image elements. Protected or incomplete sources need an approved integration. Magento configurable products and complex promotions require an authoritative variant feed. Shopify public catalogues commonly omit reliable quantities. Structured product pages frequently omit dispatch confirmation or statutory MRP.

Example JSON product with a supplier-confirmed price, stock and fulfilment endpoint:

```json
{"id":"tee-01","name":"Training tee","brand":"Partner","category":"T-shirts","currency":"INR","url":"/products/tee-01","images":["https://media.example.com/tee.webp"],"inventoryUrl":"/inventory/tee-01","fulfillmentReady":true,"mrp":1299,"variants":[{"sku":"TEE-M","color":"Black","size":"M","stock":12,"sourcePrice":"999.00"}]}
```

The inventory endpoint returns the current complete product object. A missing exact quantity, unavailable supplier or inconsistent checkout price blocks purchase. A marketplace supplier also needs active accepted terms, an authorized brand/category, approved commercial fields, supplier unit cost, MRP and tax details. Regular retail prices and compare-at prices never substitute for a verified statutory MRP. Retain MRP validation for goods subject to it. An explicit discontinued flag unpublishes a listing. A source outage preserves the previous listing. Sources that remove rows without discontinuation signals must supply an availability endpoint or a discontinuation feed.

## Worker and credentials

API and worker need the same MongoDB replica set, PARTNER_IMPORT_ENABLED=true and PARTNER_IMPORT_KEY containing 32 random bytes in hexadecimal. Supply the encryption key and partner credentials through managed secrets. Set PARTNER_IMPORT_EMBEDDED=true to run the queue inside the API. Sleeping hosts resume overdue jobs on wake. For continuous processing use an always-on API or launch a separate process with npm run partner:worker. The process creates additive indexes and resumes checkpointed work. Polling defaults to five minutes. Catalogue size and partner access limits affect traversal time. An authenticated event requests a fresh traversal. It does not guarantee instantaneous propagation of every variant. Real-time vendor events require a partner adapter or relay that speaks the signing contract.

POST /api/partner-events/{connectionId} with raw JSON and headers X-Partner-Timestamp (Unix seconds) and X-Partner-Signature (lowercase hex HMAC-SHA256 of timestamp + "." + raw body). Exact redeliveries are coalesced. Product fields are read back from the authorized source.

A supplier with an inventory reservation service can configure a same-origin base URL. The worker and checkout use idempotent PUT requests to {base}/{reservationId}/hold, /commit and /release with reservationId and items. Return the same ID and the resulting state (held, committed or released). A hold must include a UTC expiresAt, between 15 seconds and 24 hours ahead. Confirm the supplier's deduplication, stock allocation and cancellation semantics in staging.

## Verification and rollback

Run npm run check and npm audit. With a disposable loopback MongoDB replica listening on PARTNER_TEST_PORT, run node scripts/qa/partner-import.cjs and node scripts/qa/partner-scale.cjs. They use uniquely named databases. The separate frontend browser test exercises the React admin, supplier terms, checkout, callback and reversal using controlled external services.

To withdraw an import, pause the connection, bulk unpublish its products and inspect existing holds, orders and refunds. Rollback of recorded product changes checks for later edits. Retain the backend checkout safeguards and worker reconciliation until outstanding orders and reservations have been resolved. Preserve source records, snapshots and keys for audit. No existing customer or order collection needs destructive migration.

## Import a brand from its homepage

In Admin → Brands, open **Import brand catalogue**, paste the official HTTPS homepage and choose **Import and list products**. A previously configured origin reuses its supplier and price policy. On first use, choose the supplier and confirm any required category, currency, dispatch, MRP and feed settings. When several supplier connections share the origin, choose the intended supplier. Use the normal product editor for individual products.

The worker checkpoints the source cursor and each processed row in MongoDB. Review the unique count and the brand's supplied total when available. A partial run records its access error or count discrepancy. A transient page failure retries from its checkpoint. Unseen products keep their previous state. Missing prices and unknown stock are retained as private source drafts with reasons under **Imported products and overrides**. Correct the source or settings and select **Retry failures**. Editor listings that match a canonical source link and brand keep their manually configured prices and stock. Conflicting matches require review.

By default, product media must be hosted on the partner origin. Shopify sources also support cdn.shopify.com. Set PARTNER_MEDIA_HOSTS to a comma-separated list of additional explicitly approved hostnames if needed. Feed/API credentials apply only to the approved HTTPS origin. For a separately hosted feed, arrange an authorized same-origin endpoint. The existing server checkout applies shipping and COD rules and revalidates selected supplier variants.

## Stock and purchase recovery

Use the Operations page to compare supplier-reported stock with restricted storefront previews. The report groups stock signals, expired checks and purchase holds by connected brand. Its 24-hour recovery totals count distinct listings per transition. A product may have both a pause and a recovery in that period.

The inventory worker records each source option and keeps the original import. For a Shopify source with existing catalogue approval, dispatch, single-unit support, stock and price sync and automatic release enabled, the pricing worker may release only the options supported by current MRP evidence. This applies to status-only manual retail with no supplier reservation service. A blocked option stays on the import for the next check. A listing can therefore be orderable and still have an incomplete MRP record. The worker keeps the full hold when it cannot preserve the original stock ledger or a protected price. An unresolved replacement ID, changed SKU or removed committed option requires a review.

A supplier price list can cover the entire catalogue. Use manufacturer-declared tax-inclusive amounts for India. A product-level amount must cover all its options. For differences use stable variant IDs or exact variant links. An approved product link with a variant query covers only that variant. Never substitute a crossed-out price for a declared MRP without applicable documented supplier confirmation. The next successful eligible check can release a system hold. Exclusions and administrator unpublishing remain in effect.

Checkout validates the exact published tuple, source identity, eligibility and price again. Stock without a quantity supports one locally tracked unit only under the saved supplier policy. A status signal cannot reserve a unit at the brand. An unavailable source or unverified price must never become a successful checkout.

### Verifying the purchase path

An official product page can explicitly declare a product-wide MRP in its manufacturer section. For supported Shopify pages the reader requires the canonical product URL, a single matching product panel, INR metadata, an unambiguous declaration and an exact match to every option in the page's variant picker. The reader checks each ID, SKU, size, colour and current selling price. A retailer's ordinary sale amount is never an MRP. An Ajax compare-at value is considered only under a current, separately approved comparison policy. Checkout re-reads page-based evidence before accepting payment.

The inventory log groups actual purchase restrictions by stock state. A product with a partially approved selection can have missing evidence on other options while already accepting orders. Check the blockedByMrp count and the importer’s individual listing issues to distinguish these cases.

For a local test, start an isolated single-node MongoDB replica set on loopback and set PARTNER_TEST_PORT. Run `node scripts/qa/drift-checkout.cjs`. This uses a unique disposable database and a simulated payment provider. It checks that a single permitted size can be ordered at its Smart ₹99 price while other sizes are held and that retrying the payment cannot create a second order.
