"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { audit, hints } = require("../scripts/qa/official-evidence.cjs");
const source = { platform: "shopify", origin: "https://brand.example",
  currency: "INR", repairEnabled: true };

function sample(overrides = {}) {
  const url = source.origin + "/products/arc";
  const options = [{name:"Colour"}, {name:"Size"}];
  const variants = [{id:101, sku:"XS1", price:"699.00", compare_at_price:"999.00",
    option1:"Black", option2:"XS"}];
  const product = {id:12, title:"Bold Arc Oversized T-shirt [ Women's ]",
    handle:"arc", options, variants, images:[]};
  const offer = {"@type":"Offer", sku:"XS1", url:url + "?variant=101", price:699, priceCurrency:"INR"};
  const markup = JSON.stringify({"@type":"Product", url, offers:offer});
  const html = '<script type="application/ld+json">' + markup + '</script>';
  const data = new Map([
    [source.origin + "/products.json?limit=50&page=1", JSON.stringify({products:[
      {...product, id:11, title:"Bold Arc Oversized T-shirt [ Men's ]", handle:"other",
        variants:[{...variants[0], id:100, sku:"XSM"}]}, product]})],
    [source.origin + "/products/other", "<main>Unrelated listing</main>"],
    [url, html],
    [url + ".js", JSON.stringify({id:12, variants:[{id:101, sku:"XS1", price:69900,
      available:true, options:["Black","XS"], ...overrides}]})],
  ]);
  return audit(source, async (_, url) => {
    assert.ok(data.has(url));
    return {url, buffer:Buffer.from(data.get(url))};
  }, () => {});
}

test("read-only probe distinguishes similar titles and ignores comparison prices", async () => {
  const [other, arc] = await sample();
  assert.equal(other.blackXS, undefined);
  assert.equal(arc.matched, 1);
  assert.equal(arc.explicit, 0);
  assert.deepEqual(arc.blackXS, {variant:101, inStock:true, hasMrp:false, retailPaise:79900});
  assert.deepEqual(hints('<style>MRP</style><script>MRP</script><p>Maximum retail price</p>'),
    {text:1, structured:0, otherScripts:1, metadata:0});
});

test("avoid attributing stock or prices to a mismatched option", async () => {
  for (const data of [{options:["Black","S"]}, {currencyCode:"USD"}, {available:1},
    {sku:"different"}, {price:100}]) {
    const [, arc] = await sample(data);
    assert.equal(arc.blackXS, undefined);
  }
});

test("coverage counts declared ceilings, comparison only and missing evidence separately", () => {
  const {comparisonCoverage} = require("../scripts/qa/official-evidence.cjs");
  const {shopify} = require("../utils/partner/adapters");
  const row = shopify({id: 910, title:"Top", handle:"top", options:[{name:"Size"}],
    variants:["S","M","L","XL"].map((size,i) => ({id:51+i, option1:size, sku:"SKU"+i,
      price:"699.00", compare_at_price: i < 3 ? "999.00" : null})), images:[]},source);
  row.variants[0].mrp = "999.00";
  assert.deepEqual(comparisonCoverage([row], source),
    {explicit:1, comparisonOnly:2, neither:1, invalid:0, productsWithComparisonOnly:1});
  assert.equal(row.variants[1].mrp, undefined);
});
