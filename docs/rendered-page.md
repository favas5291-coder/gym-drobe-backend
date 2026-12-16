# Optional offline inspection of product pages

The generic sitemap importer can inspect previously downloaded anonymous HTML when an inline script supplies Product or ProductGroup JSON-LD. This feature is off by default. The regular API, embedded importer and ordinary worker need no new packages.

## Deployment

1. Confirm the brand permits automated processing, including rendering, for the applicable public catalogue. The caller must apply its normal authorization, robots, rate and response checks before handing HTML to the renderer.
2. Provision a dedicated worker with a supported Playwright version including `routeWebSocket` and its matching sandboxed Chromium. Run as a non-root user. Isolate browser processes from application files, secrets, local services and outbound networks, including DNS. Enforce CPU, memory and process limits. Leave rendering disabled where those controls are unavailable.
3. On that worker only, set `PARTNER_IMPORT_EMBEDDED=false` and `PARTNER_RENDERER_ISOLATED=true`. List individually approved exact HTTPS origins in `PARTNER_RENDERER_ORIGINS`, separated by commas, such as `https://catalogue.example.test,https://shop.example.test`. Subdomains require their own entries. Wildcards and paths do not match other hosts.
4. Remove the origin or unset the isolation flag and restart the worker to disable inspection. Do not enable it on the shared Render API host.

## Boundaries

Only initial imports awaiting publication can use this fallback. Paused sources, credentialed connections, feeds, redirected pages, pages with multiple top-level products and complete static records are excluded. An incomplete static record can be supplemented only when the identifier and canonical URL match. The worker passes only the vetted HTML and its public URL into an empty browser context. Never pass account pages, personalized HTML, secrets or customer data.

The first navigation receives the existing HTML from memory. Offline mode, route interception, a restrictive sandboxed content security policy and WebSocket blocking prevent the page from loading assets, submitting forms or following links. Remote scripts and interactions requiring a session cannot run. An isolated system-level network policy remains essential. Each page gets a fresh browser, a 2 MB input cap and a bounded rendering window.

Inspection requires a matching canonical URL, same-origin photographs and a single unconditional INR offer per item. A single Product needs a product ID or SKU. ProductGroup inspection requires a group ID and an explicit list of at most 64 child Products with unique variant IDs and option combinations. It supports native radio swatches and single-select controls for colour, size, flavour, weight and pack. It changes only those local inputs and can expand native specification disclosures. It never clicks a button or follows an external swatch link.

A variant is recorded only when the selected control values, variant ID, lead photo URL, INR price and visible stock status agree with its own structured offer on two successive observations. Disabled options, nonexistent combinations and mismatches cannot grant stock or imply a sellout. Partial reads record both declared and observed counts and never replace a known complete option set. Ingredients and other facts that differ by option remain on their own variants. Group-level display of shared extracted facts requires agreement across all declared options.

The result is an untrusted private draft with `publicationRestricted: true`. Its observations cannot authorize a public offer, checkout, payment or supplier order. Inventory, MRP, discounts and dispatch permissions require independent evidence. Missing browser support, navigation, timeouts and ambiguous product identities produce no draft. Connect a permitted structured catalogue when dynamic data requires remote resources.

## Local verification

The ordinary backend test suite checks eligibility without a browser. For the optional synthetic Chromium test, provide Playwright on the Node module path and run the following from the backend checkout.

```sh
GYMDROBE_TEST_RENDER_BROWSER=/usr/bin/chromium node --test --test-concurrency=1 tests/rendered-page.test.js tests/rendered-variants.test.js
```

The test injects a local binary and disables the Chromium sandbox for synthetic fixtures only. It checks that the production launcher requests the sandbox. This exercise verifies offline hydration and rejection cases using reserved test domains. Verify platform isolation separately before enabling a worker.
