// Fresh, anonymous sessions. Stop at the quote and never press the payment button.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const site = 'https://www.gymdrobe.com';
const api = 'https://gym-drobe-backend.onrender.com/api';
const quote = api + '/payments/checkout/quote';
const pin = '673001';
const preferred = '6b1e3ab16d59792a103b2b08';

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

async function check(browser, product, bag) {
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
    const color = product.colors?.[0] || '';
    await page.goto(path + (color ? '?colour=' + encodeURIComponent(color) : ''),
      {waitUntil: 'domcontentloaded'});
    const layout = page.locator('.product-detail-layout');
    const buy = layout.getByRole('button', {name: /^buy now$/i}).first();
    const add = layout.getByRole('button', {name: /^add to (bag|cart)$/i}).first();
    await buy.waitFor();
    await add.waitFor();
    if (bag) {
      await add.click();
      await page.getByRole('link', {name: /View bag & checkout/i}).first().click();
      await page.waitForURL(/\/cart/);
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
    const pay = page.locator('.gd-checkout-pay:enabled').filter({hasText: /pay.*place order/i});
    await pay.waitFor();
    await page.waitForFunction(total => {
      const value = document.querySelector('.gd-checkout-pay')?.textContent.match(/[\d,.]+/);
      return value && Number(value[0].replaceAll(',', '')) === total;
    }, q.pricing.finalTotal);
    console.log('LIVE_CHECKOUT', JSON.stringify({at: new Date(), path, color,
      via: bag ? 'desktop bag' : 'mobile Buy Now', pin, total: q.pricing.finalTotal,
      courierConfirmed: q.deliveryReview.courierCoverageConfirmed, submitted: false}));
  } finally {
    await context.close();
  }
}

// One option per candidate, capped regardless of catalogue size. A product-level stock
// flag does not prove that the sampled colour and size are also available.
async function checkCatalogue(data) {
  const rows = Array.isArray(data) ? data : data.products || data.data;
  const candidates = rows.filter(p => !p.catalogueOnly && p.purchasable !== false &&
    p.price > 0 && ['in-stock', 'low-stock'].includes(p.stockStatus));
  console.log('LIVE_CATALOGUE', JSON.stringify({at: new Date(), visible: rows.length,
    preview: rows.filter(p => p.catalogueOnly).length, candidates: candidates.length}));
  const offset = Math.floor(Date.now() / 86400000) * 10;
  for (let i = 0; i < Math.min(10, candidates.length); i++) {
    const p = candidates[(offset + i) % candidates.length];
    const item = {id: p._id, quantity: 1, selectedColor: p.colors?.[0] || '',
      selectedSize: p.sizes?.includes('M') ? 'M' : p.sizes?.[0] || ''};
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

async function run() {
  const response = await fetch(api + '/products', {signal: AbortSignal.timeout(40000)});
  assert.ok(response.ok, 'Failed to load the public catalogue');
  const data = await response.json();
  const product = chooseProduct(data);
  const browser = await chromium.launch({channel: 'chrome'});
  try {
    await check(browser, product, false);
    await check(browser, product, true);
  } finally {
    await browser.close();
  }
  await checkCatalogue(data);
}

if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = {allowed, chooseProduct, checkCatalogue};
