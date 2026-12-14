# Operations dashboard and order reconciliation

The API uses the existing admin role and bearer session. The dashboard is available at `/admin/operations`. The team view combines measured worker signals with on-demand support and shipment events. Delivery is event-driven. Brand research shares the inventory worker and product listing shares the pricing worker. A missing signal is shown as unavailable even when the setting is enabled.

## Order accounting

All report amounts are in integer INR paise. Today begins at midnight in India, the week starts Monday and the month starts on its first day. Reports group orders by **order creation date**. Sales exclude cancelled, pending-payment and failed orders. Only orders explicitly marked as non-demo participate. Payment receipts include collections before refunds. The code checks collected amounts against retained money and completed refunds. Customer balances due and COD advances are separate.

Confirmed purchases come from the same private fulfilment lines for automated and manual purchases. Each line covers the whole ordered quantity. An automated attempt is counted only when the purchase reference, amount and supplier shipping match the line. Configured policy fees support a forecast only. The order page can record a single aggregate other-expenses amount per purchased line, including taxes, gateway charges and incidentals.

An admin can enter a verified order-wide receipt in the ledger. All fields are required, including confirmed zeros. The breakdown replaces previous line-level expenses in the report. Supplier purchases and original shipping remain separate. Enter actual gateway charges, taxes, return shipping, other costs and supplier credits received. Use a unique supplier invoice or receipt reference with no personal data or payment credentials. This action records evidence only. It never transfers money. A corrected receipt needs a new reference. Previous observations are preserved. Changed payment, refund or purchase amounts invalidate an earlier confirmation.

The dashboard withholds the complete contribution total for incomplete order cohorts. The reconciled subtotal includes only the stated number of fully costed, paid, delivered orders and settled refunds with adequate evidence. Treat contribution as sales less confirmed direct costs. Profit after overhead needs a separate company-level accounting close. Supplier marketplace payables and pending settlements come from the existing entitlement ledger and remain distinct from direct purchases. Missing line evidence is shown as unconfirmed.

## Recovery and history

The finance worker uses a renewable MongoDB lease and a four-minute cooldown. Each active runner checks once a minute. It scans back through the previous watermark to include in-flight changes, using content-addressed snapshots for repeat safety. The first run reads eligible order history in batches. This is a record of observed states. It cannot reconstruct intermediate changes between scans. The daily summary covers the previous India calendar day and records when the summary was produced. Missed days after the first run are recovered in batches of seven. A later refund updates current order reports while past daily reports retain their original figures.

- `GET /api/admin/operations?period=today` accepts today, week or month.
- `GET /api/admin/operations/ledger?period=month&limit=25` reads order rows, most recent first. The limit can be 1–100.
- `GET /api/admin/operations/ledger/:orderId/history` reads previous snapshots. References to payment and supplier transaction IDs are SHA-256 digests. Adding revision amounts together would double-count sales.
- `POST /api/admin/operations/ledger/:orderId/expenses` records a verified breakdown using the current row’s evidenceVersion and a unique reference. Stale entries or concurrent writes return a conflict.
- `GET /api/admin/operations/daily` lists previous daily closes.

Run `node tests/operations.test.js` for arithmetic and health checks. Run `node scripts/qa/operations.cjs` for isolated admin, database and lease checks using a local MongoDB on the partner test port. No external supplier request or payment is needed.
