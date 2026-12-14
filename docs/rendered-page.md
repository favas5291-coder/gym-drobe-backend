# Optional offline inspection of product pages

The generic sitemap importer can inspect previously downloaded anonymous HTML when an inline script creates Product JSON-LD. This feature is off by default. The regular API, embedded importer and ordinary worker need no new packages.

## Deployment

1. Confirm the brand permits automated processing, including rendering, for the applicable public catalogue. The caller must apply its normal authorization, robots, rate and response checks before handing HTML to the renderer.
2. Provision a dedicated worker with a supported Playwright version including `routeWebSocket` and its matching sandboxed Chromium. Run as a non-root user. Isolate browser processes from application files, secrets, local services and outbound networks, including DNS. Enforce CPU, memory and process limits. Leave rendering disabled where those controls are unavailable.
3. On that worker only, set `PARTNER_IMPORT_EMBEDDED=false` and `PARTNER_RENDERER_ISOLATED=true`. List individually approved exact HTTPS origins in `PARTNER_RENDERER_ORIGINS`, separated by commas, such as `https://catalogue.example.test,https://shop.example.test`. Subdomains require their own entries. Wildcards and paths do not match other hosts.
4. Remove the origin or unset the isolation flag and restart the worker to disable inspection. Do not enable it on the shared Render API host.

## Boundaries

Only initial imports awaiting publication can use this fallback. Paused sources, credentialed connections, feeds, redirected pages and pages with a static Product record are excluded. The worker passes only the vetted HTML and its public URL into an empty browser context. Never pass account pages, personalized HTML, secrets or customer data.

The first navigation receives the existing HTML from memory. Offline mode, route interception, a restrictive sandboxed content security policy and WebSocket blocking prevent the page from loading assets, submitting forms or following links. Remote scripts and interactions requiring a session cannot run. An isolated system-level network policy remains essential. Each page gets a fresh browser, a 2 MB input cap and a bounded rendering window.

Inspection accepts a single matching canonical URL, a product ID or SKU, same-origin photographs and a single unconditional INR offer. The result is an untrusted private draft with `publicationRestricted: true`. Its observed price cannot authorize a public offer, checkout, payment or supplier order. Inventory, MRP, discounts and dispatch permissions require independent evidence. Missing browser support, timeouts, multiple offers, variant groups and ambiguous identities produce no draft. Connect a permitted structured catalogue when dynamic data requires remote resources.

## Local verification

The ordinary backend test suite checks eligibility without a browser. For the optional synthetic Chromium test, provide Playwright on the Node module path and run the following from the backend checkout.

```sh
GYMDROBE_TEST_RENDER_BROWSER=/usr/bin/chromium node --test tests/rendered-page.test.js
```

The test injects a local binary and disables the Chromium sandbox for synthetic fixtures only. It checks that the production launcher requests the sandbox. This exercise verifies offline hydration and rejection cases using reserved test domains. Verify platform isolation separately before enabling a worker.
