// Fresh, anonymous sessions. Stop at the quote and never press the payment button.
const assert = require('node:assert/strict');
const {fetchPage} = require('../../utils/partner/crawl');
const {shopify} = require('../../utils/partner/adapters');
const {extract, usable} = require('../../utils/partner/pageMrp');
const {resolve, amounts, amount} = require('../../utils/partner/mrp');
const {quote: smartPrice, hundredths} = require('../../utils/partner/pricing');
const {getVariantStock} = require('../../utils/orderInventory');

const site = 'https://www.gymdrobe.com';
const api = 'https://gym-drobe-backend.onrender.com/api';
const quote = api + '/payments/checkout/quote';
const pin = '673001';
const preferred = '6b1e3ab16d59792a103b2b08';

const leggingsId = '6b1e3a036d59792a103b2a3c';
const lavender = [
  {size: 'M', sku: 'EML2292103', id: 46202429702191},
  {size: 'XS', sku: 'EML2292101', id: 46202429636655},
  {size: 'S', sku: 'EML2292102', id: 46202429669423},
  {size: 'L', sku: 'EML2292104', id: 46202429734959},
];
const source = {platform: 'shopify', origin: 'https://coitonic.com',
  currency: 'INR', repairEnabled: true};
const official = source.origin + '/products/easy-move-leggings';
const wait = () => new Promise(resolve => setTimeout(resolve, 1000));

// Observe official, anonymous sources once for the four options. The production
// crawler checks robots, redirects, host, byte limits and delays on each read.
// No saved mappings, price feeds or supplier credentials enter this probe.
async function brandEvidence(readPage = fetchPage) {
  async function read(suffix, types) {
    const url = official + suffix;
    const response = await readPage(source, url, types);
    assert.equal(response.url, url);
    return response.buffer.toString('utf8');
  }
  const html = await read('', ['text/html', 'application/xhtml+xml']);
  const {product} = JSON.parse(await read('.json', ['application/json']));
  const ajax = JSON.parse(await read('.js', ['application/json', 'application/javascript', 'text/javascript']));
  const raw = shopify(product, source);
  assert.equal(raw.url, official);
  assert.equal(raw.id, 8479083561007);
  assert.equal(ajax.id, raw.id);
  assert.ok(!raw.unsupported && usable(raw, source));
  raw.pageMrp = extract(html, raw);
  const variants = resolve(raw, source).variants;
  return lavender.map(({size, sku, id}) => {
    const variant = variants.find(v => v.id === id);
    const options = ajax.variants.filter(v => v.id === id || v.sku === sku);
    const live = options[0];
    const unknown = reason => ({evidence: 'unknown', reason});
    if (!variant || variant.sku !== sku || variant.color !== 'Lavender' || variant.size !== size ||
        options.length !== 1 || live.id !== id || live.sku !== sku ||
        variants.filter(v => v.color === 'Lavender' && v.size === size).length !== 1)
      return unknown('variant-mismatch');
    if ([product, ajax, live, product.variants.find(v => v.id === id)].some(v =>
      [v.currency, v.currencyCode, v.priceCurrency].some(c => c && c !== 'INR')))
      return unknown('currency-mismatch');
    if (live.options && (!Array.isArray(live.options) ||
        live.options.length !== raw.optionNames.length ||
        live.options.some((o, i) => o !== (/^colou?r$/.test(raw.optionNames[i]) ? 'Lavender' : size))))
      return unknown('variant-mismatch');
    if (raw.pageMrp.conflicts.includes(String(id))) return unknown('conflict');
    if (!raw.pageMrp.matches.includes(String(id))) return unknown('unmatched-page-offer');
    const expected = smartPrice({currency: 'INR', priceMode: 'smart99', sourcePrice: variant.sourcePrice});
    if (expected.sourcePaise !== live.price || variant.conditionalPrice || raw.conditionalPrice)
      return unknown('price-mismatch');
    const mrp = variant.mrp == null ? null : hundredths(variant.mrp, 'MRP', 1e10);
    // Conflicting official declarations need a review even if the
    // production price ceiling already chose the lower of the two.
    const pageAmount = new Map(raw.pageMrp.values).get(String(id));
    const declared = variant.mrpEvidence?.length ? variant.mrpEvidence : raw.mrpEvidence || [];
    if (new Set([...declared.map(amount), pageAmount, variant.mrp].filter(v => v != null)).size > 1)
      return unknown('conflicting-declarations');
    // Ajax monetary fields can use a different unit. Do not infer an MRP
    // from such a field when no independent declaration was recognized.
    if (mrp === null && (amounts(live).length || amounts(ajax).length))
      return unknown('ajax-mrp-needs-unit-check');
    return {
      evidence: mrp === null ? 'no-explicit-mrp' : 'explicit-mrp',
      mrpPaise: mrp, method: variant.mrpMethod,
      brandAvailable: typeof live.available === 'boolean' ? live.available : null,
      smartRetailPaise: expected.sellingPaise,
      checkedAt: new Date(raw.pageMrp.checkedAt), reviewBy: new Date(raw.pageMrp.expires),
    };
  });
}

function inspectQuote(status, body, size, productId = leggingsId, color = 'Lavender') {
  const q = body?.quote;
  if (!q && body?.success === false &&
      ((status === 409 && ['PRODUCT_UNAVAILABLE', 'SUPPLIER_RECHECK_REQUIRED',
        'STOCK_UNAVAILABLE', 'PRODUCT_PRICE_INVALID'].includes(body.code)) ||
       (status === 400 && body.code === 'INVALID_VARIANT')))
    return {ready: false, code: body.code};
  assert.equal(status, 200, 'Unexpected response to ' + color + ' ' + size);
  assert.equal(body.success, true);
  assert.equal(q.inventoryReserved, false);
  assert.equal(q.checkoutPaymentAvailable, true);
  assert.equal(q.deliveryReview.pincode, pin);
  assert.equal(q.deliveryReview.available, true);
  assert.equal(q.deliveryReview.ready, true);
  assert.equal(q.items.length, 1);
  const item = q.items[0];
  assert.equal(item.product, productId);
  assert.equal(item.selectedColor ?? '', color);
  assert.equal(item.selectedSize ?? '', size);
  assert.equal(item.quantity, 1);
  assert.equal(q.pricing.currency, 'INR');
  assert.ok(item.price > 0 && q.pricing.finalTotal > 0);
  assert.equal(item.price, q.pricing.subtotal);
  assert.equal(hundredths(q.pricing.finalTotal, 'total', 1e10),
    hundredths(q.pricing.totalAfterCoupon, 'net', 1e10) + hundredths(q.pricing.shipping, 'delivery', 1e10));
  return {ready: true, amount: item.price, total: q.pricing.finalTotal,
    courierConfirmed: q.deliveryReview.courierCoverageConfirmed === true};
}

async function checkLavender({readPage, request = fetch, pause = wait, log = console.log} = {}) {
  let observations;
  try {
    observations = await brandEvidence(readPage);
  } catch (error) {
    const reason = error.code === 'ROBOTS_DENIED' ? 'policy' :
      error.retryAfterMs != null ? 'throttle' : 'retrieval-or-validation-failure';
    observations = lavender.map(() => ({evidence: 'unknown', reason}));
  }
  const failures = [];
  for (const [index, variant] of lavender.entries()) {
    const {size, sku, id} = variant;
    const evidence = observations[index];
    const sourceUrl = official + '?variant=' + id;
    const item = {id: leggingsId, quantity: 1, selectedColor: 'Lavender', selectedSize: size};
    if (evidence.evidence === 'unknown')
      log('::warning::Official MRP check inconclusive for ' + sku + ' (' + evidence.reason + ')');
    await pause();
    const response = await request(quote, {method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(12000), headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({items: [item], pincode: pin, deliveryMethod: 'standard',
        paymentMethod: 'razorpay'})});
    const status = response.status;
    const info = {at: new Date(), sourceUrl, sku, size, currency: 'INR', ...evidence,
      product: leggingsId, pin, status, submitted: false};
    if ([401, 403, 429].includes(status) || status >= 500) {
      log('LIVE_LAVENDER', JSON.stringify({...info, ready: null}));
      throw Error('Stopping quote checks on HTTP ' + status);
    }
    try {
      const result = inspectQuote(status, await response.json(), size);
      if (!result.ready) log('::warning::Ordering held for Lavender ' + size + ' (' + result.code + ')');
      else {
        const paise = hundredths(result.amount, 'retail', 1e10);
        if (evidence.mrpPaise != null) assert.ok(paise <= evidence.mrpPaise);
        if (evidence.brandAvailable === false || (evidence.smartRetailPaise && paise !== evidence.smartRetailPaise))
          log('::warning::Verify current stock or pricing override for ' + sku);
      }
      log('LIVE_LAVENDER', JSON.stringify({...info, ...result}));
    } catch {
      log('LIVE_LAVENDER', JSON.stringify({...info, ready: null, validation: 'failed'}));
      failures.push(sku);
      log('::error::Unexpected quote for ' + sku + ' (HTTP ' + status + ')');
    }
  }
  return failures;
}

function chooseProduct(data) {
  const rows = Array.isArray(data) ? data : data.products || data.data;
  const eligible = rows.filter(p => !p.catalogueOnly && p.purchasable !== false &&
    p.price > 0 && !p.sizes?.length && ['in-stock', 'low-stock'].includes(p.stockStatus));
  const product = eligible.find(p => p._id === preferred) || eligible[0];
  assert.ok(product, 'No in-stock product without a size selector for the live check');
  assert.match(product._id, /^[a-f0-9]{24}$/);
  return product;
}

function allowed(request, productId) {
  const url = new URL(request.url());
  if (url.protocol !== 'https:') return false;
  if (['GET', 'OPTIONS'].includes(request.method())) {
    return ['www.gymdrobe.com', 'gymdrobe.com', 'gym-drobe-backend.onrender.com',
      'api.postalpincode.in', 'fonts.googleapis.com', 'fonts.gstatic.com',
      'res.cloudinary.com', 'cdn.shopify.com', 'coitonic.com'].includes(url.hostname);
  }
  if (request.method() !== 'POST' || url.href !== quote) return false;
  const body = request.postDataJSON();
  const item = body.items?.[0];
  return body.items?.length === 1 && (item?.id || item?.product) === productId &&
    item.quantity === 1 && ['', pin].includes(body.pincode ?? '');
}

async function check(browser, product, bag, selection) {
  const folder = 'test-results/live-inbox/' + (selection ? 'clothing/' : '');
  const mobile = !bag;
  const context = await browser.newContext({
    viewport: mobile ? {width: 390, height: 844} : {width: 1440, height: 1000},
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
  });
  try {
    await context.route('**/*', route =>
      allowed(route.request(), product._id) ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(45000);
    const path = site + '/product/' + product._id;
    const color = selection?.selectedColor ?? (product._id === preferred && product.colors?.includes('Brown')
      ? 'Brown' : product.colors?.[0] || '');
    const query = new URLSearchParams();
    if (color) query.set('colour', color);
    if (selection?.selectedSize) query.set('size', selection.selectedSize);
    await page.goto(path + (query.size ? '?' + query : ''),
      {waitUntil: 'domcontentloaded'});
    const layout = page.locator('.product-detail-layout');
    const buy = layout.getByRole('button', {name: /^buy now$/i}).first();
    const add = layout.getByRole('button', {name: /^add to (bag|cart)$/i}).first();
    await buy.waitFor();
    await add.waitFor();
    await page.screenshot({path: folder + 'buy-' + page.viewportSize().width + '.png', fullPage: true});
    if (bag) {
      await add.click();
      await page.getByRole('link', {name: /View bag & checkout/i}).first().click();
      await page.waitForURL(/\/cart/);
      await page.locator('.cart-checkout:enabled').first().waitFor();
      await page.screenshot({path: folder + 'bag-' + page.viewportSize().width + '.png', fullPage:true});
      await page.locator('.cart-checkout:enabled').first().click();
    } else {
      await buy.click();
    }
    await page.waitForURL(/\/checkout/);
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === quote && r.request().method() === 'POST' &&
        r.request().postDataJSON().pincode === pin),
      page.locator('input[name=pincode]').fill(pin),
    ]);
    const data = await response.json();
    assert.equal(response.status(), 200, 'Checkout quote rejected ' + (data.code || response.status()));
    const q = data.quote;
    assert.equal(q.checkoutPaymentAvailable, true);
    assert.equal(q.inventoryReserved, false);
    assert.equal(q.deliveryReview.pincode, pin);
    assert.equal(q.deliveryReview.available, true);
    assert.equal(q.pricing.currency, 'INR');
    assert.ok(q.pricing.finalTotal > 0);
    const selected = response.request().postDataJSON().items[0];
    assert.equal((selected.selectedColor || '').toLowerCase(), color.toLowerCase());
    if (selection) assert.equal(selected.selectedSize, selection.selectedSize);
    const pay = page.locator('.gd-checkout-pay:enabled').filter({hasText: /pay.*place order/i});
    await pay.waitFor();
    await page.waitForFunction(total => {
      const value = document.querySelector('.gd-checkout-pay')?.textContent.match(/[\d,.]+/);
      return value && Number(value[0].replaceAll(',', '')) === total;
    }, q.pricing.finalTotal);
    await page.screenshot({path: folder + 'quote-' + page.viewportSize().width + '.png', fullPage: true});
    console.log('LIVE_CHECKOUT', JSON.stringify({at: new Date(), path, color, size: selection?.selectedSize,
      via: bag ? 'desktop bag' : 'mobile Buy Now', pin, total: q.pricing.finalTotal,
      courierConfirmed: q.deliveryReview.courierCoverageConfirmed, submitted: false}));
  } finally {
    await context.close();
  }
}

// One option per candidate, capped regardless of catalogue size. A product-level stock
// flag does not prove that the sampled colour and size are also available.
function sampleOption(p) {
  const colors = p.colors?.length ? p.colors : [''];
  const sizes = p.sizes?.length ? p.sizes : [''];
  for (const selectedColor of colors) {
    for (const selectedSize of sizes) {
      if (getVariantStock(p, selectedSize, selectedColor) > 0)
        return {id: p._id, quantity: 1, selectedColor, selectedSize};
    }
  }
  return null;
}
async function checkCatalogue(data) {
  const rows = Array.isArray(data) ? data : data.products || data.data;
  const candidates = rows.filter(p => !p.catalogueOnly && p.purchasable !== false &&
    p.price > 0 && ['in-stock', 'low-stock'].includes(p.stockStatus));
  console.log('LIVE_CATALOGUE', JSON.stringify({at: new Date(), visible: rows.length,
    preview: rows.filter(p => p.catalogueOnly).length, candidates: candidates.length}));
  const offset = Math.floor(Date.now() / 86400000) * 10;
  for (let i = 0; i < Math.min(10, candidates.length); i++) {
    const p = candidates[(offset + i) % candidates.length];
    const item = sampleOption(p);
    if (!item) {
      console.log('::warning::No selectable inventory for in-stock product ' + p._id);
      continue;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
    const response = await fetch(quote, {method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(12000), headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({items: [item], pincode: pin, deliveryMethod: 'standard',
        paymentMethod: 'razorpay'})});
    const {quote: q, code} = await response.json();
    const ready = response.ok && q?.checkoutPaymentAvailable && q?.deliveryReview?.available &&
      q?.inventoryReserved === false && q?.pricing?.finalTotal > 0;
    console.log('LIVE_QUOTE', JSON.stringify({at: new Date(), item, pin, status: response.status,
      code, ready: !!ready, total: q?.pricing?.finalTotal, shipping: q?.pricing?.shipping}));
    if (!ready) console.log('::warning::Review sampled option of ' + p._id + ' at PIN ' + pin);
    if ([401, 403, 429].includes(response.status) || response.status >= 500) {
      throw new Error('Stopping quote checks on HTTP ' + response.status);
    }
  }
}

// Report the distinction between a visible listing, a brand stock
// observation and a customer quote. Never reserve an item or start payment.
async function checkActivation(data, request = fetch, pause = wait, log = console.log) {
  const rows = (Array.isArray(data) ? data : data.products || data.data)
    .filter(p => String(p.brand).trim().toLowerCase() === 'coitonic');
  const previews = rows.filter(p => p.catalogueOnly);
  const heldOptions = previews.flatMap(p => p.previewStatus?.options || []);
  log('LIVE_ACTIVATION', JSON.stringify({at: new Date(), brand: 'COITONIC',
    visible: rows.length, previews: previews.length,
    heldOptions: heldOptions.length,
    heldWithStock: heldOptions.filter(v => v.state === 'available').length,
    publicRetail: previews.filter(p => p.previewStatus?.options?.some(v => v.retailPaise > 0)).length,
    candidates: rows.filter(p => !p.catalogueOnly && p.purchasable !== false &&
      p.price > 0 && ['in-stock', 'low-stock'].includes(p.stockStatus)).length}));
  const failures = [];
  for (const [id, selectedColor, selectedSize] of [
    ['6b1e3a136d59792a103b2a51', 'Black', 'XS'],
    ['6b1e3a086d59792a103b2a42', 'Grey', 'M'],
    ['6b1e3a166d59792a103b2a54', 'Black', 'L'],
    // Easy Move has a separate four-size probe. Include Curves Flex and
    // Nova Racerback alongside the original regression samples.
    ['6b1e3a206d59792a103b2a60', 'Black', 'XS'],
    ['6b1e3a1d6d59792a103b2a5d', 'Maroon', 'XS'],
    ['6b1e3a0a6d59792a103b2a45', 'Red', 'XL'],
    ['6b1e3a236d59792a103b2a63', 'Black', 'XS'],
    ['6b1e3a276d59792a103b2a66', 'Black', 'XS'],
    ['6b1e39f06d59792a103b2a24', 'blue', 'S'],
    ['6b1e39f96d59792a103b2a30', 'grey', 'M'],
    ['6b1e39f26d59792a103b2a27', 'grey', 'M'],
    ['6b1e39f46d59792a103b2a2a', 'grey', 'M'],
    ['6b1e39f76d59792a103b2a2d', 'grey', 'M'],
    ['6b1e3a1a6d59792a103b2a5a', 'Light Grey', 'L'],
  ]) {
    const p = rows.find(row => row._id === id);
    const item = { id, quantity: 1, selectedColor, selectedSize };
    const info = { item, pin, submitted: false };
    if (!p) {
      log('LIVE_ACTIVATION_SAMPLE', JSON.stringify({...info, ready: null, reason: 'not-in-catalogue'}));
      continue;
    }
    await pause();
    const response = await request(quote, {method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(12000), headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({items: [item], pincode: pin, deliveryMethod: 'standard',
        paymentMethod: 'razorpay'})});
    const result = inspectQuote(response.status, await response.json(), selectedSize, id, selectedColor);
    const state = p.previewStatus?.options?.find(v => v.color === selectedColor && v.size === selectedSize)?.state;
    const held = !!p.catalogueOnly || p.purchasable === false;
    log('LIVE_ACTIVATION_SAMPLE', JSON.stringify({...info, status: response.status, held, state, ...result}));
    if (held && result.ready) failures.push(id);
  }
  assert.deepEqual(failures, [], 'Checkout accepted an option still presented as restricted');
}

async function run() {
  const response = await fetch(api + '/products', {redirect: 'error', signal: AbortSignal.timeout(40000)});
  assert.ok(response.ok, 'Failed to load the public catalogue');
  const data = await response.json();
  const regression = require('./store-options.cjs');
  const products = Array.isArray(data) ? data : data.products || data.data;
  const releaseCheck = process.env.GITHUB_EVENT_NAME === 'pull_request';
  // Compare exact public membership across deployments without logging
  // whole product records or customer data.
  const ids = products.map(p => String(p._id)).sort();
  console.log("PUBLIC_MEMBERSHIP", JSON.stringify({
    visible: ids.length,
    previews: products.filter(p => p.catalogueOnly).length,
    idsSha256: require("node:crypto").createHash("sha256").update(ids.join("\n")).digest("hex"),
    serverTiming: response.headers.get("server-timing"),
  }));
  if (releaseCheck) regression.saveSnapshot(products);
  let sourceProbeBlocked = false;
  const failures = await checkLavender({
    readPage: async (...args) => {
      try { return await fetchPage(...args); }
      catch (error) { sourceProbeBlocked = true; throw error; }
    },
  });
  const product = chooseProduct(data);
  if (product._id !== preferred || !product.colors?.includes('Brown')) {
    console.log('::warning::Brown Signature Cap control unavailable. Testing another selection.');
  }
  const {chromium} = require('playwright-core');
  const browser = await chromium.launch({channel: 'chrome'});
  try {
    await check(browser, product, false);
    await check(browser, product, true);
    // Exercise a real sized item too, through the same non-reserving boundary.
    const sized = regression.selectable(products).find(item => item.selectedSize);
    if (sized) {
      const garment = products.find(p => p._id === sized.id);
      await check(browser, garment, false, sized);
      await check(browser, garment, true, sized);
    }
    await regression.filterCheck(browser, products, allowed);
    const samples = [['6b1e3a136d59792a103b2a51', 'bold-arc', 'Black', 'XS']];
    if (releaseCheck) samples.push(['6b1f9fa5bf076d2d4288aa88','pique','Berry Blue','S'],
      ['6b1e3a036d59792a103b2a3c','easy-move','Lavender','M'],
      ['6b1e3a086d59792a103b2a42','drift','Grey','M']);
    for (const [id, label, colour, size] of samples) {
      if (!products.some(row => row._id === id)) continue;
      for (const width of [390, 1440]) {
        const context = await browser.newContext({viewport: {width, height: 940}, isMobile: width === 390,
          hasTouch: width === 390, serviceWorkers: 'block'});
        try {
          await context.route('**/*', route => route.request().method() === 'GET' &&
            allowed(route.request(), id) ? route.continue() : route.abort());
          const page = await context.newPage();
          await page.goto(site + '/product/' + id + '?' + new URLSearchParams({colour, size}), {waitUntil:'domcontentloaded'});
          const area = page.locator('.product-detail-layout');
          const buy = area.getByRole('button', {name: /^buy now$/i}).first();
          const held = area.locator('.gd-preview-actions');
          await held.or(buy).first().waitFor({timeout: 30000});
          await page.evaluate(() => document.fonts.ready.then(() => true));
          await page.screenshot({path: 'test-results/live-inbox/' + label + '-' + width + '.png',fullPage:true});
          console.log(label === 'bold-arc' ? 'LIVE_BOLD_ARC' : 'LIVE_PREVIEW', JSON.stringify({label, width, held: await held.isVisible(),
            buyNow: await buy.isVisible(), submitted:false}));
        } finally { await context.close(); }
      }
    }
  } finally {
    await browser.close();
  }
  await checkActivation(data);
  if (releaseCheck) await regression.review(products, quote, pin, inspectQuote);
  else await checkCatalogue(data);
  // Supplier availability cannot turn a production quote failure into a pass.
  // Share the crawler's rate limit and never retry a throttled source here.
  if (!sourceProbeBlocked) {
    try {
      await require('./official-evidence.cjs').audit(source);
    } catch (e) {
      console.log('::warning::Official sample incomplete. Review supplier access and evidence.');
      console.log('OFFICIAL_REVIEW', JSON.stringify({status:e.httpStatus, policy:e.code === 'ROBOTS_DENIED'}));
    }
  }
  assert.deepEqual(failures, [], 'Review unexpected Lavender quote responses');
}

if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = {allowed, chooseProduct, checkCatalogue, checkLavender, brandEvidence, inspectQuote, checkActivation, sampleOption};
