"use strict";

// Read-only public checks. There are no credentials, account cookies,
// payment calls, marketing events or device subscriptions in this job.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { mkdir } = require("node:fs/promises");
const output = "test-results/live-inbox";
const site = "https://www.gymdrobe.com";
const api = "https://gym-drobe-backend.onrender.com/api";
// The workflow runs on a PR and on backend deployment, before the separate
// frontend is released. Those observations are a baseline. Nightly checks
// and manually dispatched checks enforce both parts of the rollout.
const enforce = ["schedule", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME);

async function readProtected(path) {
  const response = await fetch(api+path,{redirect:"error",signal:AbortSignal.timeout(20000)});
  const status = response.status;
  await response.body?.cancel();
  assert.ok(status === 401 || (!enforce && status === 404), path+" returned "+status);
  console.log("PRIVATE_CHECK",path,status);
}

async function visit(browser, width, path) {
  const context = await browser.newContext({viewport:{width,height:850},locale:"en-IN",
    isMobile:width < 600, hasTouch:width < 600, serviceWorkers:"block",reducedMotion:"reduce"});
  try {
    const page = await context.newPage();
    await page.route("**/*", route => {
      const r = route.request(), url = new URL(r.url());
      const allowed = url.origin === site || url.origin === new URL(api).origin ||
        (r.resourceType() === "image" && ["cdn.shopify.com","res.cloudinary.com","coitonic.com"].includes(url.hostname));
      return r.method() === "GET" && allowed && url.protocol === "https:" ? route.continue() : route.abort();
    });
    await page.addInitScript(() => {
      window.sample = {cls:0, lcp:null, requests:0};
      if ("Notification" in window) Notification.requestPermission = () => {
        window.sample.requests++; return Promise.resolve("denied");
      };
      new PerformanceObserver(list => {
        window.sample.lcp = Math.round(list.getEntries().at(-1).startTime);
      }).observe({type:"largest-contentful-paint",buffered:true});
      let first, last, score = 0;
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          if (e.hadRecentInput) continue;
          if (!first || e.startTime-last >= 1000 || e.startTime-first >= 5000) {
            first = e.startTime; score = 0;
          }
          last = e.startTime;
          score += e.value;
          window.sample.cls = Math.max(window.sample.cls,score);
        }
      }).observe({type:"layout-shift",buffered:true});
    });
    const response = await page.goto(site+path,{waitUntil:"domcontentloaded",timeout:30000});
    assert.ok(response?.ok());
    const inbox = path === "/notifications";
    const ready = page.getByRole("button",{name:"Set up a guest inbox",exact:true});
    if (inbox) await ready.waitFor({timeout:6500}).catch(()=>{});
    await page.waitForTimeout(2200);
    const metrics = await page.evaluate(() => ({
      ...window.sample, ttfb:Math.round(performance.getEntriesByType("navigation")[0].responseStart),
      overflow:document.documentElement.scrollWidth > innerWidth+1,
    }));
    const offered = inbox ? await ready.isVisible() : null;
    console.log("LIVE_PAGE_SAMPLE",JSON.stringify({path,width,offered,...metrics}));
    assert.equal(metrics.requests,0);
    await page.screenshot({path:output+"/"+(inbox?"inbox":"home")+"-"+width+".png"});
    if (inbox && enforce) {
      assert.ok(offered,"Guest inbox option is missing.");
      assert.equal(metrics.overflow,false);
    }
  } finally { await context.close(); }
}

async function run() {
  await mkdir(output,{recursive:true});
  for(const path of ["/messages","/admin/operations/founder","/admin/operations/performance","/admin/partner-imports/drafts","/admin/partner-imports/000000000000000000000000/import-batches","/admin/manual-fulfilment"])
    await readProtected(path);
  const browser = await chromium.launch({channel:"chrome"});
  try {
    for (const width of [390,1366]) for(const path of ["/","/notifications"])
      await visit(browser,width,path);
  } finally { await browser.close(); }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
