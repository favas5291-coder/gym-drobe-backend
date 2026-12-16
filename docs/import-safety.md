# Catalogue change controls

A live import stages each page and checks it before saving products. The worker compares known identifiers and offers in integer paise. The first page of a new scope also receives a private sample check of up to five records. Every record still runs through ordinary validation. MRP evidence and publication approvals are independent.

## Reading the change report

As an authenticated administrator, open the importer and view the brand's change history. The corresponding partner endpoint is `GET /:id/import-batches`. It returns the last 20 transactions that changed products and the most recent full-scope job's `difference`. One job can commit many batches. "Added" counts new Product records. "Changed" includes updates to underlying supplier facts. "Held" counts incoming records quarantined before a write. "Absent" is unknown until a comparable, complete traversal confirms which previously stored, non-discontinued records were missing. Absence alone never authorises a removal.

Only completed full imports and syncs establish size baselines. The scope combines the connection, saved configuration revision, platform and currency. The first run following deployment establishes a new baseline. Earlier jobs without measurements do not qualify. For paginated feeds with no declared total, a sharp drop may first become measurable on the last page. Check for changes on earlier batches. Already committed valid pages stay in place. Cross-product price and stock checks operate on each source page. The per-option checks also run inside the transaction.

A partial result preserves prior records for the affected items, does not advance the whole-source freshness clock and reports the source problem. Never count this as a completed review. Check the reported units and columns, repair the upstream source or connection, then run the import again. Do not override pricing or stock to silence an alert.

## Limits

These optional server settings specify the defaults used by the checks. Invalid values outside the ranges retain the defaults.

| Setting | Default | Range | Use |
| --- | ---: | --- | --- |
| PARTNER_GUARD_SAMPLE | 5 | 3–100 | Minimum comparable products for group checks |
| PARTNER_GUARD_FRACTION | 0.8 | 0.5–1 | Share with a drop to zero stock or a widespread price change |
| PARTNER_GUARD_SHRINK | 0.5 | 0.25–0.95 | Fraction missing relative to the last completed scope |
| PARTNER_GUARD_PRICE_FACTOR | 4 | 2–100 | Maximum ratio between new and previous positive source prices, in either direction |

The established pricing review threshold of 25% defines a substantial price change. A product contributes to the group price check when at least half its matched options cross that threshold. When at least half a page of product IDs are duplicates, the page requires review. Currency mismatches, lost variant identifiers and implausible scale changes can hold individual records.

## Reversing a batch

1. Pause the affected connection. Other brands continue working.
2. Open the batch preview at `GET /:id/import-batches/:batch`. Review the fields to restore, protected fields and proposed publication holds. A recent verified change, different product link or protected publication can exclude a record.
3. Confirm through the admin interface. The request to `POST /:id/import-batches/:batch/undo` includes the exact preview token. A changed record or resumed connection invalidates the preview. A successful reversal cannot run twice.
4. Review the saved fields and the audit events. The server checks the resulting records in the same transaction and aborts on an unexpected difference.
5. Correct the upstream data and resume. Fresh stock and price verification followed by an explicit product selection is required to release a reversed commercial change. A blanket publication action cannot clear that hold.

Only matching, import-managed content fields may be restored. Later edits remain intact. Undoing an addition or changed commercial terms holds the product for review. No inventory counts, reservations, orders, payments, stale offers or price evidence are replayed. Reversing content does not delete the current source evidence. Retain records for audit and resolve any mismatch with the source.
