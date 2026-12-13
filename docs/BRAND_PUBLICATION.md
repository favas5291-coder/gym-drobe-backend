# Publishing connected brands

Open **AI Brand Importer**. Choose **+ Add brand**, paste the official website and choose **Import & Publish Products**. An unfamiliar supplier needs one setup. Confirm only actual supplier terms. Returning to a connected site reuses the existing connection.

For an existing brand, select it and follow the one main action. The top counts describe the whole import. Waiting includes every unpublished product, including drafts that are ready for the next approval. **Publish Remaining Products** rechecks eligible items. **Fix & Publish** also retries recoverable data issues. Each listing is checked independently. The store link opens the public collection without a gender filter. The collection can include older manual listings.

**Advanced Settings** contains the product grid, bulk selection, supplier configuration, diagnostics and the last operation. A completed subset can leave other products waiting. To authorize later recovery, enable publishing waiting products after all checks pass in supplier settings and review the changes. Manual archives, unresolved identity conflicts and products excluded by an earlier selection remain separate. Legacy publication holds stay closed until approval. Publishing a selected subset excludes unselected ready items. Updating active listings alone grants no new publication approval.

## Supplier evidence

For a recurring source, open **Advanced Settings → Set up an MRP source for the whole brand**. Connect a direct approved CSV, XML or JSON supplier feed or a shared Google Sheet. Keep feed authorization and the existing partner encryption key in the deployment secret store. A comparison field needs supplier confirmation, scope, evidence and an expiry. Only specific products covered by documentation may be exempted. A manually uploaded price cannot raise a lower manufacturer ceiling. See [packaging evidence](PACKAGE_MRP.md) for the optional local review tool.

For a one-time request use **Connect Supplier Prices**. Send the missing-only spreadsheet or review the message and share its private link yourself with the approved supplier. Each link accepts a single reply for seven days. Creating a replacement invalidates the previous link. Records expire from the request collection after 30 days. Choose **Review Supplier Prices**, verify the sender and confirm the matched prices. Check the resulting publication count and approve publishing. Conflicting or unmatched prices remain separate. A reply alone grants no authority to publish or reprice. The importer saves approved MRPs separately from the short-lived reply. Use recurring sources when prices can change.

Smart ₹99 uses the source selling price in paise. An explicit ceiling exception can sell at the verified MRP only when the supplier cost, gateway, shipping and tax inputs are available, the resulting profit clears the approved threshold and the ceiling covers the source price. Manual price overrides remain protected. All prices are checked again at checkout.

## Operational checks

Existing MongoDB collections gain optional publication state, approval, selection and media check fields. Index creation uses the existing startup process. Jobs revalidate each listing and commit products, change records and progress in bounded transactions. Failed batches split to isolate a bad row. A recent valid snapshot can service an approved subset without advancing brand inventory timestamps. A stale check requires fresh source data. Long-running jobs may resume when a lease expires. Do not run old and new workers together for a prolonged period. Drain active jobs before a rollback.

Monitor the daily inventory digest, worker startup checks and import history. Colour photos use explicit product associations. The worker samples one eligible Shopify CDN photo at a time on idle polls. An HTTP 404 or 410 triggers a review alert. Enriched Shopify media are fetched incrementally. Uncertain photo assignments remain fallbacks.

Use the health endpoint to check the embedded worker and compare observed run times with the selected cadence. The daily GitHub wake schedule helps recover delayed checks. A sleeping web service cannot guarantee five-minute checks. An always-on worker requires separate hosting approval. Never rotate a production key, clear approval holds or schedule a destructive rescan as part of release.

## Listing quality and updates

For connections with automatic repairs, the worker cleans supplier markup and organizes supported facts into description, materials, features, care, specifications and package contents. A small local multinomial naive Bayes classifier scores English lines against curated feature, care and other examples. It selects existing copy and uses fixed templates for facts such as fabric, weight and cut. It has no access to tools, publication permissions or supplier terms. This does not require an external AI account. A lack of evidence leaves individual details blank. A missing description can fall back to the title. Review unusually formatted or non-English catalogues before authorizing publication.

The worker uses the source launch timestamp when known. For new listings the automatic New Arrivals flag covers the first 30 days after launch. Existing merchandising decisions and manual edits remain protected. The two inventory selectors can represent other option types such as weight and flavour. Additional axes retain the offered combinations without adding unobserved sizes or colours.

The public Shopify adapter can check a bounded number of supplemental product pages per catalogue page. It accepts explicit structured MRP evidence only for the same product and variant URL, SKU, currency and current price. A changed identity or price invalidates the cache. It expires after at most 24 hours. Checkout rechecks page evidence where used. A missing or ambiguous MRP stays in review. A connection must support the approved catalogue or feed format. See [BigCommerce setup](BIGCOMMERCE.md).

The daily automation report is in **Admin → Brands → Inventory Sync**. Its activity window ends at 04:00 IST. The current brand and attention counts reflect the latest snapshot. Optional configured admin email and deliberate sharing use summary counts only. No supplier requests or WhatsApp messages are sent by default.
