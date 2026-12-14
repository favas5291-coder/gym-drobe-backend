const test = require("node:test");
const assert = require("node:assert/strict");
const { groupBrands } = require("../utils/brandLogos");
const { discover } = require("../utils/brandLogoSources");
const vector = require("../utils/brandVector");
test("directory separates active available stock from sold-out and preview records", () => {
  const products = [
    {brand:"COITONIC", isActive:true, price:599, stock:3, reviewCount:5},
    {brand:" COITONIC ", isActive:true, price:499, stock:0},
    {brand:"Coitonic", isActive:false, catalogueOnly:true, stock:3, price:499},
    {brand:"Only", isActive:false, catalogueOnly:true, stock:3, price:499}
  ];
  const records = [{_id:"coitonic",website:"secret",approved:{media:"b".repeat(24)}}];
  const rows = groupBrands(products,records,false,true);
  assert.equal(rows.length,2);
  assert.equal(rows[0].count,3);
  assert.equal(rows[0].available,1);
  assert.equal(rows[0].reviews,5);
  assert.ok(rows[0].logoPath);
  assert.equal(rows[0].website,undefined);
  assert.equal(rows[1].available,0);
  assert.equal(groupBrands(products,records,false,false).length,1);
});
test("official static SVG metadata is imported as raster artwork only", async () => {
  const html = '<script type="application/ld+json">{"@type":"Brand","logo":"/logo.svg"}</script>';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="90"><path fill="white" d="M0 0h100v20H0z"/></svg>';
  const [candidate] = await discover("https://example.org",async (url,image)=>({url,type:image?"image/svg+xml":"text/html",buffer:Buffer.from(image?svg:html)}));
  assert.equal(candidate.mime,"image/webp");
  assert.equal(candidate.source,"https://example.org/logo.svg");
  assert.equal(Buffer.from(candidate.base64,"base64").toString("ascii",8,12),"WEBP");
  for (const invalid of ['<svg onload="x" />','<svg><script/></svg>','<svg><image href="https://example.org" /></svg>', '<!DOCTYPE x><svg/>']) {
    await assert.rejects(vector(Buffer.from(invalid)));
  }
});
test("admin flags repeated names and conflicting brand prefixes without rewriting records", () => {
  const products = [{brand:"CULT",name:"Bottle"}, {brand:"COITONIC",name:"cult Tumbler"}, {brand:"COITONIC",name:"Tee"}, {brand:"COITONIC",name:"tee"}];
  const [brand] = groupBrands(products,[],true,false);
  assert.equal(brand.toReview.length,2);
  assert.equal(products[1].brand,"COITONIC");
  assert.equal(groupBrands(products,[],false,true)[0].toReview,undefined);
});
