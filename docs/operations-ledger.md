# Operations dashboard and order reconciliation

## Monitoring and reporting

The operations panel shows fifteen responsibilities across shared backend processes. A role only gets an active signal from observed work or a recent heartbeat. Monitoring a payment provider does not establish merchant eligibility or confirm a bank deposit. Spending limits are separate from a provider balance.

The supervisor checks a rotating sample of up to 128 public records every 30 minutes. It checks local stock, variant selection, price and photography metadata without reserving units. A pass means the sampled selection cleared these local checks. Customers still need live stock verification and a successful checkout. Holds include catalogues awaiting evidence and sold out records. The separate recovery report explains preview restrictions. The supervisor commits its cursor and sample together under its lease and stores up to five product examples for the admin. No supplier credentials or customer information go into those examples.

Access monitoring stores anonymous counts for seven days. A 15-minute window with ten rate limits or at least twenty denials affecting at least one request in five prompts review. The signal never changes customer access. Shopping reminder health respects the existing live gate and consent checks.

The daily briefing covers orders from midnight through 9 pm India time and retries after an interruption. Full-day reporting remains separate. Reports group orders by creation time and use known costs. Export from the authenticated dashboard, using the workbook for multilingual names. Keep exported files private.

Use a disposable loopback replica set for the operations, drift checkout and quality scale scripts under `scripts/qa`. The scale script inserts synthetic inventories at four sizes through 100,000 products and measures parallel catalogue samples and full scans. The frontend paired browser check exercises payment recovery in a separate synthetic store.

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

## Optional critical alerts

Alerts are off by default. To opt in, set `GYMDROBE_OPERATIONS_ALERT_EMAIL` on the operations runner to a single active GymDrobe administrator's login email. The runner checks the account at every poll. It uses the existing Gmail sender configuration. Clear the setting and restart the runner to disable alerts.

While running, the worker checks about once a minute, independently of the finance scan. It groups urgent fulfilment lines (including changes in stock, price and negative contribution), uncertain purchases and supplier purchase reviews, catalogue connection errors, open review tickets and worker health problems. Worker checks cover enabled inventory and pricing updates, finance, enabled live purchasing and pending manual orders. Missing first heartbeats have a three-minute startup grace period. An offline runner cannot report its own outage.

Email contains only category counts and links to the authenticated admin dashboards. Counts show 100+ beyond the first hundred records per group. A shared database lease and hashed incident keys suppress repeats across workers and restarts. A new issue can trigger a combined alert at most once every five minutes. An observed recovery clears that incident. A definite rejection can retry after the cooldown. Ambiguous delivery, including a crash after reserving a send, suppresses automatic resending for the same issue to avoid duplicates. Check the admin dashboard and runner logs if delivery is uncertain.

Run `node tests/operations-alerts.test.js` for isolated checks with simulated storage and email delivery.

## Operations supervisor

The existing operations worker runs the supervisor in embedded or separate worker mode. Its MongoDB lease permits one check per three minutes across instances. Failed passes back off for up to 15 minutes. A lost lease aborts the observation and any proposed repairs together. The dashboard marks a gap over six minutes as overdue. Failures leave the last completed observation intact and expose the last failure time. Monitoring is independent of email configuration.

The admin-only `GET /api/admin/operations/supervisor?limit=10` endpoint returns recent observations and the latest catalogue response sample. The issue list prioritizes uncertain purchases, urgent fulfilment and escalated support cases. It also checks worker signals, catalogue connection problems, blocked listings, old jobs, failed configured review exports and slow checks. Categories are counted separately and can overlap. Counts over 100 display as 100+. The first detected time describes the current run of consecutive observations of a category. A cleared category means the next completed check no longer observed that signal. It does not establish who fixed it or that a purchase completed.

Normal lease expiry, supplier retries, stock, prices and publication remain with the existing workers. The supervisor restores a missing schedule only for an active, previously successful, unpaused connection with repairs enabled, a positive sync interval and no recorded failure. Eligible jobs must be syncs older than five minutes with no attempts, no recorded scan error and either a queued job missing its due date or an overdue running job missing its lease expiry. The supervisor retains the checkpoint and creates a schedule-restored audit event in the same transaction, once per job. Up to five jobs can be repaired per check. Set `GYMDROBE_SUPERVISOR_REPAIR=false` on the runner to turn off schedule repair while keeping monitoring. The supervisor never initiates purchases, contacts suppliers, changes approvals or clears product holds.

With partner imports enabled, completed GET responses to the product and brand APIs contribute to anonymous one-minute request counts, elapsed milliseconds, counts at or above one second and 5xx counts. Each API process flushes one aggregate per active minute outside the request path. Shutdown flushes pending data. Process crashes and failed writes can lose samples. A check flags the previous 15 completed minute buckets with at least 20 responses if 20% or more took at least one second or 5% or more returned 5xx. The thresholds are operational alerts. They do not measure browser rendering, mobile experience, unique visitors or conversion. No URLs, users, request bodies, headers or device identifiers enter these metrics.

Samples and observations expire after 35 days. Daily reports retain technical totals. Missing samples appear as unavailable. Financial warnings distinguish open refunds, payment mismatches and negative contributions or forecasts. Manual purchase counts require every line purchased with no corresponding successful automated attempt. Mixed purchases contribute to the total and are excluded from the all-manual and all-automatic subtotals.

Use `node --test tests/operations*.test.js` and `node scripts/qa/operations.cjs` with a local replica set. The latter exercises concurrent supervisor runs, access controls, running and queued schedule repair, pause and retry exclusions, metrics and recovery transitions in an isolated database.

## Purchase restrictions by brand

Open **Store operations → Operations supervisor → Purchase restrictions**. The first connection has the most restricted listings with recent stock. Select another affected connection to review its causes and latest checks. The action opens that brand in the existing importer with its saved approvals intact.

The supervisor records one admin-only report in the same transaction as its regular observation. `GET /api/admin/operations/recovery` reads that report without repeating a catalogue scan. It returns a null snapshot before the first successful scan and marks an observation older than six minutes as stale. A failed scan leaves the previous snapshot untouched and produces a supervisor alert. Totals cover all matching products. The report includes details for up to 100 affected connections, ranked by reported availability, with the full connection count shown if truncated.

A restricted listing here is a visible, inactive catalogue preview with reciprocal product and import links. Archived, discontinued, excluded and manually withdrawn records are ignored. This explains why these products display without active buy controls. It excludes drafts, ordinary active products and temporary cart or checkout failures.

- **With reported stock** requires at least one available option in a valid fresh preview.
- **Sold out** requires every reported option to be sold out.
- **Stock unclear** includes stale or failed checks, missing options, and preorder, backorder or unknown options without another available option.
- **Missing verified MRP** is counted separately from the primary cause. It can overlap a stock, price or supplier issue. A connected supplier list must still match the relevant variants.

Counts of restored and paused purchases use distinct listings per transition type from the partner worker's purchase-recovered and purchase-paused audit events. A listing can appear in both groups within the same day. Dashboard figures cover the preceding 24 hours. Daily reports use the closed India calendar day and its last successful restriction snapshot. Before transition logging starts, historical transitions cannot be reconstructed. The dashboard never creates inventory, accepts evidence or changes purchasing eligibility.
