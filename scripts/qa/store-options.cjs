'use strict';

// Public storefront regression only. The browser can read public resources
// and request an anonymous, non-binding price quote. Never submit payment.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {getVariantStock} = require('../../utils/orderInventory');
const shop = 'https://www.gymdrobe.com/shop';
const dir = 'test-results/live-inbox/';
const options = values => values?.length ? values : [''];

function selectable(products) {
  const items = [];
  for (const p of products) {
    if (p.catalogueOnly || p.purchasable === false || p.purchaseEligible === false ||
        p.delivery?.available === false || !(p.price > 0)) continue;
    for (const selectedColor of options(p.colors)) {
      for (const selectedSize of options(p.sizes)) {
        if (getVariantStock(p, selectedSize, selectedColor) > 0) {
          items.push({id: p._id, quantity: 1, selectedColor, selectedSize});
          if (items.length >= 100) return items;
        }
      }
    }
  }
  return items;
}

async function filterCheck(browser, products, allowed) {
  for (const width of [390, 1440]) {
    const ctx = await browser.newContext({viewport: {width, height: 935}, isMobile: width === 390,
      hasTouch: width === 390, serviceWorkers: 'block'});
    try {
      await ctx.route('**/*', route => route.request().method() === 'GET' &&
        allowed(route.request(), '') ? route.continue() : route.abort());
      const page = await ctx.newPage();
      page.setDefaultTimeout(45000);
      await page.goto(shop + (width === 390 ? '' : '?availability=in-stock'), {waitUntil:'domcontentloaded'});
      if (width === 390) await page.getByRole('button', {name:'Available to buy', exact:true}).click();
      await page.getByRole('button', {name:'Available to buy', pressed:true}).waitFor();
      await page.waitForURL('**/shop?availability=in-stock');
      const cards = page.locator('.shop-results .gm-product-card');
      await cards.first().waitFor();
      await page.evaluate(() => document.fonts.ready.then(() => true));
      await page.screenshot({path: dir+'shop-'+width+'.png', fullPage: true});
      const ids = await cards.locator('.gm-product-image').evaluateAll(links =>
        links.map(link => new URL(link.href).pathname.split('/').at(-1)));
      const live = new Set(products.filter(p => !p.catalogueOnly && p.purchasable !== false).map(p => p._id));
      assert.ok(ids.length && ids.every(id => live.has(id)), 'Preview or unknown listing under Available to buy');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
      await cards.first().getByRole('button', {name:/Quick add/i}).click();
      await page.getByRole('dialog').getByRole('button', {name:/Buy Now/i}).waitFor();
      await page.screenshot({path: dir+'quick-'+width+'.png'});
      console.log('LIVE_BUY_FILTER', JSON.stringify({width, at:new Date(), ids, buyNow:true}));
    } finally { await ctx.close(); }
  }
}

// Sample extra selections only on a change to this live acceptance suite.
// Daily checks retain a small, rotating sample. Stop immediately on throttling.
async function review(products, quote, pin, inspectQuote, request = fetch,
    pause = () => new Promise(resolve => setTimeout(resolve, 1300))) {
  const items = selectable(products);
  const probes = [
    ['6b1e3aad6d59792a103b2b02', 'Red', 'S'],
    ['6b1e39e86d59792a103b2a1b', 'Light Grey', 'S'],
    ['6b1e3ac56d59792a103b2b1f', 'Brown', 'S'],
    ['6b1e3abb6d59792a103b2b13', 'Black', 'S'],
    ['6b1f9fa5bf076d2d4288aa88', 'Berry Blue', 'S'],
    ['6b1f9fa5bf076d2d4288aa88', 'Berry Blue', 'XL'],
  ];
  const expected = items.length;
  for (const [id, selectedColor, selectedSize] of probes) {
    if (products.some(p => p._id === id && p.catalogueOnly))
      items.push({id, quantity: 1, selectedColor, selectedSize});
  }
  const results = [], mismatches = [];
  for (const [i,item] of items.entries()) {
    await pause();
    const at = new Date();
    const response = await request(quote, {method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(15000), headers: {'Content-Type':'application/json'},
      body: JSON.stringify({items:[item], pincode: pin, deliveryMethod:'standard', paymentMethod:'razorpay'})});
    if (![200,400,409].includes(response.status)) throw Error('Stopping option checks on HTTP '+response.status);
    const result = inspectQuote(response.status, await response.json(), item.selectedSize, item.id, item.selectedColor);
    const observation = {at, ...item, ...result, status:response.status, elapsedMs:Date.now()-at, submitted:false};
    results.push(observation);
    console.log('LIVE_SELECTION', JSON.stringify(observation));
    if (result.ready !== (i < expected)) mismatches.push(item.id);
  }
  fs.writeFileSync(dir+'shop-selections.json', JSON.stringify(results));
  assert.deepEqual(mismatches, [], 'Price quote and storefront eligibility differ');
}

// Only public fields needed to reconcile the colour, size and price. Exclude
// buyer reviews, addresses, sessions, tracking and any customer information.
function saveSnapshot(products) {
  const fields = ['_id','name','brand','gender','sizes','colors','isActive','catalogueOnly',
    'purchasable','price','discount','stockStatus','stock','variants','availabilityOptions',
    'variantPrices','variantSkus','previewStatus','optionLabels'];
  const rows = products.map(p => Object.fromEntries(fields.filter(k=>k in p).map(k=>[k,p[k]])));
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(dir+'shop-options.json',JSON.stringify({at:new Date(), products:rows}));
}

module.exports = {filterCheck, review, saveSnapshot, selectable};
