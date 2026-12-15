# Messaging and performance operations

Customers can choose order updates in their account, checkout, installation page or order confirmation. A guest choice belongs to that private guest session. The Notifications page controls the in-app topics, quiet hours in India time, the language and optional browser delivery. Promotions require their own positive choices. Native order alerts and verified shopping reminder channels have separate controls. The order record stays accessible if every option is declined.

## Receiving founder messages

Sign in as an active administrator and open /admin/operations. The founder inbox is available without a third-party provider. For a private browser alert, follow Manage admin alerts and browser notifications, select Admin alerts and founder reports, save, then enable this browser. A message on the lock screen contains no business or order data. The private reports remain behind admin authentication.

The founder service reviews recent order changes, department case events and five-minute inventory windows. It prepares a briefing at 08:00, 14:00 and 21:00 IST. The Sunday evening briefing includes the week and the first morning of the month includes the previous month. After downtime the service recovers missed report windows in sequence for up to seven days. These records summarize observed order states, so use the financial ledger for reconciliation. Open the billing or operations case for customer-specific work. Read state is separate for each admin.

## Delivery and opt-out

* Web Push uses an explicit subscriber action and browser permission. Dedicated configuration uses GYMDROBE_WEB_PUSH=true with a 32-byte GYMDROBE_PUSH_STORAGE_KEY and P-256 private scalar GYMDROBE_VAPID_PRIVATE, each encoded in unpadded base64url. With no explicit settings, only the designated Render production service can derive separate encryption and signing keys via HKDF from the 256-bit reminder secret. Rotation invalidates old device subscriptions. Reconnect each browser after rotating keys. GYMDROBE_WEB_PUSH=false stops this channel. Never paste private keys into a ticket.
* Apple and Android order notifications require signed apps with push enabled, working APNs or FCM credentials for the selected platform, token encryption, enabled registration and delivery, and GYMDROBE_NATIVE_ORDERS_ENABLED=true. Provider configuration and device consent are separate. The web inbox remains available when these channels are off.
* Founder email requires the configured GYMDROBE_OPERATIONS_ALERT_EMAIL to match the active admin, a production environment, a working Gmail sender, and that person's opt-in. Existing critical operations email has independent controls. SMS and general-purpose WhatsApp campaigns are unavailable. Existing shopping reminders retain their original opt-in and verification.
* Check pending and failed deliveries under Operations. Review ambiguous provider responses before retrying. Never replay an uncertain message automatically. Customer messages and founder reports expire after 90 days. Deleting an inbox entry marks it hidden and retains the event key through expiry for deduplication.

## Speed checks and recovery

The production API checks storefront HTML and its local health endpoint each minute. Product detail, suggestion and cart checks run every five minutes. A non-reserving checkout quote runs every ten minutes, database ping every fifteen and an approved image request hourly. Local timings exclude public network latency. The daily Live checkout through quote job samples mobile and desktop outside the hosting network. Its lab figures are individual synthetic observations. The field view relies on opted-in sampled browsers and needs real traffic.

Supervision watches the three services. A standby pass can call a stalled worker only through its normal lease. A new successful observation is required to clear an incident. Check the retained timelines and worker timestamps before claiming a fix. During complete API downtime, internal monitors also stop. Use the independent GitHub job and hosting health checks.

Use the isolated database acceptance suite, browser fixture and controlled provider tests for release checks. Never test a broadcast or submit a payment on the production site.
