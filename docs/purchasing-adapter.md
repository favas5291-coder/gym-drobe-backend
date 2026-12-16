# GymDrobe supplier ordering protocol

This is a server-side contract for a contracted supplier or authorized integration service. A storefront URL alone cannot configure purchasing. Use manual fulfilment until an authorized partner provides all capabilities and passes an end-to-end sandbox test. No live supplier is bundled with this adapter.

## Configuration

Keep `GYMDROBE_LIVE_PURCHASING` unset during development and testing. The operator can separately authorize live mode with the exact value `yes` after business approval. Each brand also requires its own positive authorization and limits in the purchasing manager. Stopping submissions will still allow read-only reconciliation of existing orders.

Only an operator with backend secrets access can set `GYMDROBE_PURCHASE_ADAPTERS`. Its JSON object uses the brand's PartnerSource ID as the key. The following is the shape, with deliberately nonfunctional placeholders.

```json
{
  "CONNECTION_ID": {
    "supplier": "SUPPLIER_ID",
    "origin": "https://catalogue.example",
    "endpoint": "https://orders.example/business/v1",
    "account": "BUSINESS_ACCOUNT_ID",
    "token": "<supplier-issued restricted bearer token>",
    "pollTracking": false
  }
}
```

The supplier ID and catalogue origin must exactly match the private connection. The endpoint must be a public HTTPS domain with an optional path of letters, digits, underscores, dashes and slashes. Do not include credentials, query strings, fragments or ports. Account IDs and order references must be 1–128 characters using letters, digits, underscores and dashes. Use a dedicated least-privilege token bound by the supplier to the identified business account. Rotate tokens through the secret store. Changes to the account, origin, endpoint, connection ID or supplier change the adapter identity. Reconcile pending orders before changing those fields.

## HTTP contract

Every request uses TLS, a bearer token, `X-Partner-Account`, and the `GymDrobePurchasing/1.0` user agent. The adapter pins a verified public IPv4 address, disallows redirects and limits each call to ten seconds. Successful responses use HTTP 200 or 201 and a JSON object with media type `application/json`. Request and response bodies are capped at 64 KiB.

1. **GET /capabilities?nonce=…** verifies business ordering capabilities. The authenticated supplier must return the fresh nonce from this request, the same account and origin, and every required capability shown below. This route must be read-only.
2. **POST /quotes** verifies the exact variant, stock, postcode, and total cost. A quote has no purchasing or payment side effects. Its opaque signed quote ID must bind the exact offer, approved account, delivery terms, currency, total cost, and expiry. The supplier must verify this binding and recheck stock atomically at order submission.
3. **POST /orders** submits the approved payload once. Its reference is repeated in the `Idempotency-Key` header. The supplier must enforce uniqueness per account, refuse conflicting requests, refuse extra charges or substitutions, and never collect payment from the recipient.
4. **GET /orders/{reference}** retrieves the account's original receipt without creating or modifying a purchase. An ambiguous response, timeout or missing lookup must keep the transaction under reconciliation. Never resubmit an uncertain purchase based on a single missing response.
5. **GET /orders/{reference}/tracking** is an optional read-only lookup for suppliers that support the signed shipment protocol below. It receives only the opaque purchase reference and the standard authentication headers.

Example capability response, with the nonce supplied by GymDrobe for this request.

```json
{
  "nonce": "REQUEST_NONCE",
  "account": "BUSINESS_ACCOUNT_ID",
  "catalogueOrigin": "https://catalogue.example",
  "currency": "INR",
  "authorizedBusinessOrders": true,
  "directShipping": true,
  "idempotency": true,
  "signedQuotes": true,
  "exactVariants": true,
  "lookupByReference": true,
  "collectOnDelivery": false
}
```

This handshake checks the authenticated service's stated capabilities. Commercial authorization, customer privacy disclosures, supplier-side enforcement and direct-shipping terms require independent review. Keep secrets, raw request and response bodies, and customer information out of logs.

## Testing

Run `node tests/purchasing-adapter.test.js` from the backend directory. Tests replace DNS and HTTPS with in-process doubles. They verify the disabled default, account binding, nonce and capability checks, idempotency headers, read-only lookup, DNS filtering, redirects, malformed receipts and size limits.

## Ordering payloads

Each fulfilment unit represents one exact order line. A multi-brand order can have several independent supplier purchases. The quote request includes the delivery postcode only.

```json
{
  "reference": "gd_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "currency": "INR",
  "payment": "business-prepaid",
  "items": [
    { "productId": "123", "variantId": "456", "sku": "123-B-M", "size": "M", "color": "Black", "quantity": 1 }
  ],
  "pincode": "560001",
  "deliveryMethod": "standard",
  "subscription": false,
  "extras": false
}
```

The quote must echo every field above. Add `available: true`, `deliverable: true`, a signed `quoteId` of 8–1024 letters, digits, underscores, dots or hyphens, and `expiresAt` in Unix milliseconds at least 16 seconds in the future. Include integer `purchasePaise` for the full ordered quantity including taxes, `shippingPaise`, and `totalPaise` equal to their sum. Any increase over the verified source item price, change in the variant, stock shortfall, unauthorized delivery terms or unexpected cost triggers review.

Only the final submission adds the quote's `quoteId`, `totalPaise` and `address` object containing fullName, phone, addressLine, landmark, city, state, pincode and country (IN). Use the authorized business account for payment. No customer login, customer payment credentials or card information should be requested.

Order acceptance and lookup must echo `reference`, `items`, `currency` and `totalPaise` exactly, with `status: "accepted"`, `paymentStatus: "paid"`, a unique `supplierOrderNumber` of 1–120 letters, digits, underscores or hyphens, and optional `expectedDeliveryDate` as YYYY-MM-DD. A lookup must return the original acceptance record even after dispatch. Send tracking changes separately as described in [delivery events](delivery-events.md).

If a receipt includes a cost breakdown, it must agree with the reservation. Optional payment, delivery and add-on fields must agree with standard prepaid shipping, no extra items or subscriptions, no collection at delivery and zero balance due. An inconsistent receipt stays in reconciliation.

## Optional tracking checks

Keep webhooks configured for timely delivery and return updates. To supplement them, configure the [connection-specific delivery key](delivery-events.md), test the supplier's tracking endpoint and set `pollTracking` to the JSON boolean `true` for that adapter. The setting affects new supplier receipts. It leaves the purchasing authorization and account identity unchanged. Webhook-only connections and existing receipts require no migration.

The endpoint returns `{"status":"pending"}` when there is no shipment yet. This acknowledgement changes no shipment facts. Otherwise return the same signed envelope as a delivery webhook, including the exact purchase `reference` and `supplierOrderNumber` inside the payload. Replays must preserve the payload bytes and use a fresh timestamp and signature. A signature for a different receipt cannot update the requested shipment.

The service checks up to ten due receipts per batch, starting a new batch one minute after the last completes. The first lookup is due 15 minutes after purchase. Each claim advances the deadline by 15 minutes so a second replica or a restart cannot immediately issue the same check. Network errors, malformed events and an unverified account or key cause backoff up to four hours. A delivered or returned-to-origin event ends forward polling for that line. Approved customer returns continue through signed webhooks. A global spending pause leaves these read-only checks running.

The admin purchasing endpoint reports the number of receipts under active monitoring, the latest successful check among those receipts, and the number with at least three consecutive failures. For a failed check, verify that the original account, tracking endpoint and signing key are still configured. Confirm the shipment with the supplier before recording a manual update. Never place a replacement order in response to a failed tracking check.

## Operating controls

- Use a MongoDB replica set with transactions. Live ordering starts disabled. A capability test can run with live mode off. Once the operator has approved production mode, the same administrator must test and explicitly authorize each eligible connection within 15 minutes. Test results are consumed on activation. Disable before changing limits or accounts.
- Automatic purchases apply only to eligible paid manual-retail lines created after activation and the latest global or brand resume. A manual claim blocks dispatch until its owner explicitly releases it. Verified Razorpay live receipts must be under 24 hours old. COD, partial payments, test receipts, kits, quantities over five, cancellations, returns, refunds and unresolved checks are excluded. Product and inventory checks must be fresh within 15 minutes. A signed, current quote and the supplier's atomic stock check are both mandatory.
- Set the expense allowance conservatively per line for gateway charges, taxes outside the quoted price, packaging and other costs. The minimum contribution must be positive after this allowance and shipping. Confirm actual expenses in manual fulfilment before booking contribution. The spending limits are per connection, cumulative per customer order and per IST calendar day. A reservation counts against both limits even when acceptance remains uncertain.
- To stop new purchases immediately, pause through the dashboard. Keep the service and lookup credentials online for reconciliation. Pausing cannot recall an already transmitted order. To retire the integration, disable each brand after resolving outstanding orders, then remove server configuration.
- While a worker checks or submits one purchase, other lines on the same connection wait in the queue. The admin flag `awaitingReceipt` covers submitted and uncertain orders. If a receipt becomes uncertain, further automatic spending on that connection is suspended. New lines routed to review remain manual once the original receipt is recovered. Other brands can continue. Repeated unresolved checks renew the lookup time without appending the same ledger alert.
- If the server switch is off while a brand policy remains enabled, the worker moves otherwise assigned lines to manual review. Re-enabling the server cannot automatically spend on these reviewed lines.
- Checks that fail before spend reservation go to manual review. From reservation onwards, any interruption or ambiguous receipt locks the line for read-only lookup. A restarted worker retries lookup without resubmission. Contact the supplier if lookup cannot resolve the reference. Never manually reorder a locked line. The worker polls after each batch at 10-second intervals in live mode, or 60 seconds otherwise. Paid line registration has its own roughly one-minute cadence. Network and queue delays can extend both.
- Run `node --test tests/purchasing*.test.js tests/delivery-support.test.js`. Run `node scripts/qa/purchasing.cjs` and `node scripts/qa/delivery-support.cjs` on a local QA replica set. The scripts use disposable databases and simulated supplier responses.

## Taking over an order line

Admin Orders and Manual Fulfilment read the same purchasing decision. The line ID identifies one position in the order, including repeated products. A claim affects only that position. An older editor-managed product link is a reference for staff and grants no purchase rights.

1. Choose **I’ll order this myself**. If an automatic quote is in progress, wait for **Assigned to you**. A submitted or uncertain order stays locked for receipt lookup, including after a restart.
2. Check the original product, variant, quantity, current price, delivery costs and stock. If the brand cannot preselect an option, select the displayed values on its site. A moved page requires a fresh match to the same supplier product and option. An unavailable or mismatched link needs review.
3. Open or copy the product link. Copy delivery details separately when the supplier needs them. These steps leave the order unpurchased. Record the supplier reference and actual cost once the supplier confirms the order. The server timestamps the receipt.
4. If no supplier order was submitted, an owner can explicitly release an eligible line back to an already authorized automatic policy. If the outcome is unclear, keep the assignment and reconcile directly with the supplier. An expired countdown never releases an assignment.

Use the brand preference to choose manual fulfilment, existing automatic purchasing, or a takeover interval of 1 to 1,440 minutes from line registration. The interval is optional. Existing enabled policies retain immediate processing by default. Policies without automatic authorization remain manual. A preference change never creates an approval or changes spending limits.

Deploy the API and purchasing worker together before exposing the new controls. To roll back, pause new automatic purchases first. Keep receipt lookup running for submitted and uncertain intents. Preserve the line versions, purchase attempts, reference keys and order snapshots. Resolve pending handovers before replacing worker code. An older worker cannot enforce the new per-brand preferences. Keep automatic spending paused until the worker supports the saved preferences.

Run `node --test tests/order-takeover.test.js tests/manual-fulfilment.test.js tests/meesho-sourcing.test.js` and `PARTNER_TEST_PORT=27157 node scripts/qa/purchasing.cjs` against a local test replica set on the indicated port. The integration script uses an isolated temporary database, generated operators and a simulated supplier.

## Transaction review

The worker checks these signals before requesting a supplier quote, during spend reservation and before the final network write. A pre-reservation issue sends the line to manual review. Any uncertainty after reservation keeps it locked for reconciliation.

- An existing order using the same provider payment ID or provider order ID requires reconciliation. The supplier contract supports standard service only. Express orders require manual handling. An inconsistent purchased postcode or payment method, or missing address content, also requires review.
- A second paid, open order for the same complete basket, price and quantities within ten minutes is a possible duplicate. A matching product in a different basket or a change to the quantity alone does not trigger this check. The comparison uses the registered account or the same guest session. With neither identifier available, buyer history is skipped.
- For registered accounts the worker checks up to 100 real orders created within 30 days. Three customer cancellations recorded by the customer cancellation workflow trigger an order confirmation check. Two orders with unresolved delivery attempts on COD trigger a delivery details check. Delivered parcels, unlabelled cancellations and automatic stock cancellations are excluded. These review thresholds are operational defaults. A delivery failure does not establish fault.
- These checks route ambiguous transactions for review. They do not refuse or cancel customer orders, alter the customer account or create a persistent risk score. The history comparison uses existing transaction fields. Names, postcodes, phone numbers and email addresses are never used to link different buyers.
