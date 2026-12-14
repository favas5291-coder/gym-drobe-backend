# Direct shipment updates and support

## Enable a connection

Keep `GYMDROBE_DELIVERY_KEYS` unset until a contracted partner or its authorized courier integration can supply authenticated shipment updates. The endpoint requires `PARTNER_IMPORT_ENABLED=true` and a MongoDB replica set for transactions. Set the secret variable to a JSON object mapping each approved 24-character lowercase PartnerSource ID to its own high-entropy secret string. Generate at least 32 random bytes per connection and encode as hex. Both parties use the resulting string as the UTF-8 signing key. Rotate through the secret store. Removing a connection key disables its updates. Keep keys, headers, payloads, customer details and supplier references out of logs.

## Submit an event

Send one HTTPS `POST /api/delivery-events` per direct shipment line with `Content-Type: application/json`. The example uses the reference from [supplier purchasing](purchasing-adapter.md). For a manually recorded purchase the partner can use a known `orderNumber` and zero-based integer `index` in place of `reference`. Each update must match the purchased line, partner connection and supplier receipt. No customer names, addresses or payment details are required.

```js
const payload = JSON.stringify({
  id: uniqueEventId,
  reference: purchaseReference,
  supplierOrderNumber: receiptNumber,
  occurredAt: confirmedShipmentTime.toISOString(),
  status: 'shipped',
  carrier: courierName,
  trackingNumber: parcelNumber,
  expectedDelivery: confirmedEstimate?.toISOString()
})
const sentAt = Date.now()
const signature = require('node:crypto').createHmac('sha256', secret)
  .update(connection + '.' + sentAt + '.' + payload).digest('hex')
const body = JSON.stringify({ connection, sentAt, payload, signature })
```

Use UTC timestamps including milliseconds. The sender clock must be within five minutes. The payload is a string of up to 4,096 characters. Use a stable, unique ID per connection and event. Send the same payload bytes with a fresh timestamp and signature on retry. Keep one tracking number and carrier per line per direction. Split items are tracked separately. A mixed order needs a separate confirmation of any lines outside this integration before the whole order can be marked delivered.

| Event | Result |
| --- | --- |
| `shipped`, `in-transit`, `out-for-delivery`, `delivered` | Update shipment and order progress after payment and purchase checks |
| `delayed`, `attempt-failed`, `delivery-failed`, `returned-to-origin` | Record an exception and flag the fulfilment line for review |
| `return-collected`, `return-in-transit`, `return-received` | Update reverse tracking for an approved return item only |

HTTP 200 includes `duplicate` for identical replays. Check input on 400, signing or clock on 401, and matching order details on 404. A 409 requires reconciliation, including changed payloads for existing IDs, conflicting records, stale events and invalid transitions. Retry 503 with backoff. Delivery events never authorize refunds or settle a supplier balance. A supplier reimbursement and a customer remedy are separate decisions.

## Customer experience and limits

Signed-in customers can view details in Track order and open a Help request. Automatic guidance uses the customer's own order, saved return policy and public product facts. The ticket stays open. Use the support inbox review filter for payment concerns, safety questions, delivery problems and disputes. Automated responses stay in the authenticated inbox. No new email, SMS, WhatsApp or push service is enabled.

Submitted, unconfirmed and completed supplier purchases require support review before cancellation. Existing order cancellation, return eligibility and payment workflows remain authoritative. Staff must verify supplier cancellation, pickup, inspection and reimbursement through their approved channels. No supplier integration or live shipment data is included.

## Local verification

Run `node tests/delivery-support.test.js`. For transactional integration run `node scripts/qa/delivery-support.cjs` with an isolated local replica set on port 27157 or set `PARTNER_TEST_PORT`. The script creates and removes its own temporary test database. The storefront's `tests/delivery-support-browser.mjs` covers a signed-in customer's assisted ticket and tracking views against a test order.
