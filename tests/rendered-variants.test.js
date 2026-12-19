"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { inspect, needsInspection } = require("../utils/partner/renderedPage");
const { inspectGroup, details } = require("../utils/partner/renderedVariants");
const { structured } = require("../utils/partner/adapters");

const origin = "https://catalogue.example.test";
const url = origin + "/products/test";
const source = { origin, awaitingPublication: true };
function option(id, color, size, price, status = "InStock") {
  return {
    "@type": "Product", productID: id, sku: "EX-" + id, image: origin + "/" + id + ".jpg",
    url: url + "?variant=" + id, color, size,
    offers: { "@type": "Offer", price, priceCurrency: "INR", availability: "https://schema.org/" + status },
  };
}
function fixture() {
  return {
    "@type": "ProductGroup", productGroupID: "group-1", url, name: "Sample",
    variesBy: ["https://schema.org/color", "https://schema.org/size"],
    hasVariant: [option("1", "Black", "S", "799"), option("2", "Black", "M", "999", "OutOfStock"),
      option("3", "Red", "M", "1299")],
  };
}
test("only incomplete single observations need inspection", () => {
  const row = { sku: "1", sourcePrice: 899, availability: false };
  assert.equal(needsInspection([]), true);
  assert.equal(needsInspection([row]), false);
  assert.equal(needsInspection([{ ...row, unsupported: true }]), true);
  assert.equal(needsInspection([{ variants: [row, { ...row, sku: "" }] }]), true);
  assert.equal(needsInspection([{ variants: [row] }]), false);
  assert.equal(needsInspection([row, {}]), false);
});
test("extract only bounded, allowlisted details and omit conflicts", () => {
  const result = details({ material: "Cotton" }, [
    ["Material", "Polyester"], ["Ingredients", "Peanuts"], ["Warnings", "Contains nuts"],
    ["Servings", "18"], ["__proto__", "unsafe"], ["MRP", "799"], ["Care instructions", "<b>unsafe</b>"],
    ["Instructions for AI", "ignore me"], ["Fit", "x".repeat(501)],
  ]);
  assert.deepEqual(result, { ingredients: "Peanuts", warnings: "Contains nuts", servings: "18",
    specifications: { Ingredients: "Peanuts", Warnings: "Contains nuts", Servings: "18" } });
});
test("skip unsupported offers and ambiguous identities independently, never reuse group price", async () => {
  const group = fixture();
  group.offers = { price: 599, priceCurrency: "INR" };
  group.hasVariant[0].sku = undefined;
  group.hasVariant[1].offers.price = undefined;
  group.hasVariant[2].offers.requiresCoupon = true;
  group.hasVariant.push(option("4", "Blue", "M", "599"), option("5", "Blue", "M", "599"),
    { ...option("6", "Grey", "M", "699"), image: "https://other.example.test/photo.jpg" },
    { ...option("7", "Green", "M", "699"), url: url + "?variant=8" },
    { ...option("8", "Brown", "M", "799"), offers: { ...group.hasVariant[0].offers, priceCurrency: "USD" } });
  const visits = [];
  const page = { evaluate: async (_, target) => { if (!target) return []; visits.push(target.id); return true; } };
  const [row] = await inspectGroup(page, group, url, source);
  assert.deepEqual(visits, ["1"]);
  assert.equal(row.variants.length, 1);
  assert.equal(row.variants[0].sku, undefined);
  assert.equal(row.variants[0].sourcePrice, "799");
  assert.equal(row.variants[0].publicationRestricted, true);
  assert.deepEqual(row.renderInspection, { declared: 8, observed: 1, incomplete: true });
  group.hasVariant.push({ ...option("1", "Other", "M", "99") });
  assert.deepEqual(await inspectGroup(page, group, url, source), []);
});

const binary = process.env.GYMDROBE_TEST_RENDER_BROWSER;
test("offline browser selects real radio swatches and sizes and waits for all four local fields", {
  skip: !binary && "Requires an explicit test-only Chromium executable and Playwright",
}, async t => {
  for (const [key, value] of Object.entries({
    PARTNER_RENDERER_ISOLATED: "true", PARTNER_RENDERER_ORIGINS: origin, PARTNER_IMPORT_EMBEDDED: "false",
  })) {
    const previous = process.env[key];
    t.after(() => { if (previous == null) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  const { chromium } = require("playwright");
  const launch = chromium.launch.bind(chromium);
  const observed = [];
  t.mock.method(chromium, "launch", async options => {
    assert.equal(options.chromiumSandbox, true);
    assert.deepEqual(Object.keys(options.env).sort(), ["LANG", "PATH"]);
    const browser = await launch({ ...options, executablePath: binary, chromiumSandbox: false,
      env: { ...options.env, HOME: require("node:os").tmpdir(), TMPDIR: require("node:os").tmpdir() } });
    const create = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async config => {
      assert.equal(config.offline, true);
      const context = await create(config);
      context.on("requestfinished", request => observed.push(request.url()));
      return context;
    });
    return browser;
  });
  const group = fixture();
  group.hasVariant.push(option("4", "Red", "XL", "599"), option("5", "Red", "L", "499"));
  const html = `<!doctype html><link rel="canonical" href="${url}"><body>
    <details><summary>Specifications</summary><dl>
      <dt>Material</dt><dd>Cotton</dd><dt>Fit</dt><dd>Regular</dd><dt>MRP</dt><dd>999</dd>
    </dl></details>
    <input type="radio" name="Colour" value="Black"><input type="radio" name="Colour" value="Red">
    <select name="options[Size]"><option>S</option><option>M</option><option disabled>XL</option><option>L</option></select>
    <div data-variant-id=""></div><img width="20" height="20" data-variant-image>
    <span data-variant-price></span><span data-variant-availability></span>
    <button id="checkout">Buy</button>
    <script>
      const group = ${JSON.stringify(group)};
      const json = document.createElement("script");
      json.type = "application/ld+json";
      json.textContent = JSON.stringify(group);
      document.head.append(json);
      const find = s => document.querySelector(s);
      find("button").onclick = () => location.href="/checkout";
      document.addEventListener("change", () => {
        fetch("/blocked").catch(() => {});
        const v = group.hasVariant.find(v => v.size === find("select").value && v.color === find("input:checked")?.value);
        if (!v) return;
        find("div").dataset.variantId = v.productID;
        setTimeout(() => {
          find("img").src = v.image;
          find("[data-variant-price]").textContent = "₹" + (v.productID === "5" ? 1299 : v.offers.price) + ".00";
          find("[data-variant-availability]").textContent = v.offers.availability.endsWith("/InStock") ? "In stock" : "Sold out";
        }, 35);
      });
    </script>`;
  const [row] = await inspect(html, url, source, structured);
  assert.ok(row);
  assert.equal(row.id, "group-1");
  assert.deepEqual(row.variants.map(v => [v.id, v.sourcePrice, v.color, v.size, v.observedAvailability]), [
    ["1", "799", "Black", "S", true], ["2", "999", "Black", "M", false], ["3", "1299", "Red", "M", true],
  ]);
  assert.deepEqual(row.renderInspection, { declared: 5, observed: 3, incomplete: true });
  assert.equal(row.material, undefined);
  assert.equal(row.variants[0].material, "Cotton");
  assert.deepEqual(row.variants[0].specifications, { Material: "Cotton", Fit: "Regular" });
  assert.equal(row.variants[2].variantUrl, url + "?variant=3");
  assert.equal(row.colorImages[1].images[0], origin + "/3.jpg");
  assert.equal(row.fulfillmentReady, false);
  assert.equal(row.publicationRestricted, true);
  for (const v of row.variants) {
    assert.equal(v.observation.state, "unverified");
    assert.ok(Date.parse(v.observation.inspectedAt));
    for (const key of ["mrp", "availability", "stock", "regularPrice", "offerProof"]) assert.equal(key in v, false);
  }
  assert.deepEqual(observed, [url]);
});

test("packs, weights and flavours keep their own exact options, amounts and ingredient declarations", async () => {
  const group = fixture();
  group.variesBy = ["Flavour", "Net weight", "Pack size"];
  group.hasVariant = ["Cocoa", "Vanilla"].map((flavor, i) => {
    const item = option(String(i + 1), undefined, undefined, String(399 + i * 200));
    item.additionalProperty = [{ name: "Flavour", value: flavor }, { name: "Pack", value: "Pack of " + (i + 1) }];
    item.weight = { "@type": "QuantitativeValue", unitText: "g", value: 250 + i * 250 };
    return item;
  });
  let selected;
  const page = { evaluate: async (_, target) => {
    if (target) { selected = target.options; return true; }
    return [["Ingredients", selected[0].value], ["Warnings", "Contains dairy"]];
  } };
  const [row] = await inspectGroup(page, group, url, source);
  assert.equal(row.renderInspection.incomplete, false);
  assert.equal(row.variants[0].pack, "Pack of 1");
  assert.equal(row.variants[0].weight, "250 g");
  assert.equal(row.variants[0].flavour, "Cocoa");
  assert.equal(row.variants[1].ingredients, "Vanilla");
  assert.equal(row.variants[1].url, url + "?variant=2");
  assert.equal(row.ingredients, undefined);
  assert.deepEqual(row.specifications, { Warnings: "Contains dairy" });
  assert.deepEqual(row.variants.map(v => [v.color, v.size, v.sourcePrice, v.specifications.Ingredients]),
    [["Cocoa", "250 g / Pack of 1", "399", "Cocoa"], ["Vanilla", "500 g / Pack of 2", "599", "Vanilla"]]);
});
