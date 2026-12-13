# Publishing connected brands

Use the existing Automatic Brand Importer. After the first supplier setup, use the brand switcher to reopen an existing import. Choose **Fix & Publish Remaining Products** to approve the current eligible set. With automatic publishing enabled, the waiting-products checkbox also authorizes later recovery of validation holds. Manual archives, unresolved identity conflicts and products excluded by an earlier selection remain separate. Legacy publication holds stay closed until approval. Publishing a selected subset excludes unselected ready items. Updating active listings alone grants no new publication approval.

## Supplier evidence

For a recurring source, choose **Connect MRP source**. Connect a direct approved CSV, XML or JSON supplier feed or a shared Google Sheet. Keep feed authorization and the existing partner encryption key in the deployment secret store. A comparison field needs supplier confirmation, scope, evidence and an expiry. Only specific products covered by documentation may be exempted. A manually uploaded price cannot raise a lower manufacturer ceiling. See [packaging evidence](PACKAGE_MRP.md) for the optional local review tool.

For a one-time request use **Request missing information from supplier**. Send the missing-only spreadsheet or review the message and share its private link yourself with the approved supplier. Each link accepts a single reply for seven days. Creating a replacement invalidates the previous link. Records expire from the request collection after 30 days. Verify the sender and review the response before applying it. A reply alone grants no authority to publish or reprice. The importer saves approved MRPs separately from the short-lived reply. Use recurring sources when prices can change.

Smart ₹99 uses the source selling price in paise. An explicit ceiling exception can sell at the verified MRP only when the supplier cost, gateway, shipping and tax inputs are available, the resulting profit clears the approved threshold and the ceiling covers the source price. Manual price overrides remain protected. All prices are checked again at checkout.

## Operational checks

Existing MongoDB collections gain optional publication state, approval, selection and media check fields. Index creation uses the existing startup process. Jobs revalidate each listing and commit products, change records and progress in bounded transactions. Failed batches split to isolate a bad row. A recent valid snapshot can service an approved subset without advancing brand inventory timestamps. A stale check requires fresh source data. Long-running jobs may resume when a lease expires. Do not run old and new workers together for a prolonged period. Drain active jobs before a rollback.

Monitor the daily inventory digest, worker startup checks and import history. Colour photos use explicit product associations. The worker samples one eligible Shopify CDN photo at a time on idle polls. An HTTP 404 or 410 triggers a review alert. Enriched Shopify media are fetched incrementally. Uncertain photo assignments remain fallbacks.

Use the health endpoint to check the embedded worker and compare observed run times with the selected cadence. The daily GitHub wake schedule helps recover delayed checks. A sleeping web service cannot guarantee five-minute checks. An always-on worker requires separate hosting approval. Never rotate a production key, clear approval holds or schedule a destructive rescan as part of release.
