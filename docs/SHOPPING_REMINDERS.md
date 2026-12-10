# Operating shopping reminders

Release the API first and then the storefront. The API starts in dry-run mode. Live dispatch requires independent deployment and database settings. A dry run records the selected message in the activity log without handing it to a provider. Only designated contacts can receive verification codes or test messages before activation.

## Deployment secrets and provider setup

- Set REMINDER_SECRET to a cryptographically random 32-byte key encoded as 64 hex characters in Render's secret store. Back it up. It protects contact encryption, contact matching and verification codes. Changing it requires a migration of existing preferences.
- Leave REMINDER_LIVE_ALLOWED unset or false for rollout. Use a MongoDB replica set with transactions, TTL indexes and an always-running API instance. The default inactivity interval is 60 minutes. The worker polls every 15 seconds. A sleeping host delays a due reminder until it wakes.
- Set REMINDER_TEST_CONTACTS to a comma-separated allowlist of controlled addresses or E.164 numbers. Use only recipients who agreed to the tests.
- Email uses EMAIL_FROM, GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN. The authenticated mailbox must have Gmail send access, permission to read its send-as settings and read access to reconcile sent messages. The business address must be primary or an accepted alias. Customer addresses can use any valid mail domain.
- Set REMINDER_WA_DISPLAY_NUMBER to +918590846237. Configure REMINDER_WA_PHONE_ID, REMINDER_WA_BUSINESS_ID, REMINDER_WA_TOKEN, REMINDER_WA_LANGUAGE, REMINDER_GRAPH_VERSION if the default changes, REMINDER_WA_APP_SECRET and REMINDER_WA_WEBHOOK_TOKEN. The business token needs messaging and management permissions for the intended number and WABA.
- Configure REMINDER_WA_PRODUCT_TEMPLATE (body parameters product name and full GymDrobe product URL), REMINDER_WA_CART_TEMPLATE (full cart URL), and REMINDER_WA_VERIFICATION_TEMPLATE (approved authentication template with code in body and copy-code button). Include STOP instructions in both shopping templates. Arrange template approval for the configured language through Meta.
- Subscribe Meta messages and status notifications to the backend HTTPS endpoint /api/reminder-events. Use REMINDER_WA_WEBHOOK_TOKEN for the subscription challenge. Signed POSTs must identify the configured phone-number ID. STOP withdraws WhatsApp shopping consent. Essential order notifications are independent.

## Test and activate

1. Open Admin → Shopping reminders. Verify the display number and email status. Keep dry run enabled. The provider lookups are read-only.
2. Use a designated contact for each intended channel. Choose Send test, confirm receipt, then reply STOP on WhatsApp or open and confirm the unsubscribe link in the email. Enter the test reference and confirm receipt in admin. The server checks for an opt-out recorded after that test.
3. From a product or populated cart, choose a channel, confirm the verification code and choose one-time or future reminders. Record a dry run and check the reason and due time. Verify provider delivery and expiry with designated contacts before requesting live activation.
4. After approval, set REMINDER_LIVE_ALLOWED=true in the backend deployment and restart it. Select Enable live delivery in admin. Each sending channel needs its own successful readiness checks and test evidence. Pause or Switch to dry run stops subsequent dispatches. Clear the deployment gate for a hard stop.
5. For an ambiguous send, inspect the provider record before taking any action. The worker reserves the cross-channel cap before handoff and never blindly retries. WhatsApp callbacks reconcile by the opaque attempt ID. Gmail reconciliation searches Sent by a stable message ID. Gmail acceptance is not evidence of delivery. Already handed-off messages cannot be recalled.

Challenges expire after ten minutes, cart links after one day, unsubscribe links and attempt logs after thirty days. One-time preferences expire after thirty days; renewable future preferences expire after one year from consent. A restored cart contains only product selections. Access to an account or order requires separate credentials. Prices and stock are checked again by normal shopping and checkout.

The paired browser fixture uses simulated providers, real authorization, a disposable Mongo replica and a controllable clock. Run the frontend tests/shopping-reminders.mjs with GYMDROBE_TEST_MONGO_URI and GYMDROBE_MARKETPLACE_BACKEND_DIR set to the paired backend. GYMDROBE_CHROMIUM_PATH can point to a local Chromium executable.
