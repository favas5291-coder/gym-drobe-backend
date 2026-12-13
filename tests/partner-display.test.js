const test = require("node:test");
const assert = require("node:assert/strict");
const { customerView, mayDisplay } = require("../utils/partner/storeVisibility");
const { decide } = require("../utils/partner/publication");
const { normalized } = require("../utils/partner/product");
const { verifyPartnerItems } = require("../utils/partner/checkout");

const supplier = {status:"active", verification:{status:"verified"}, fulfillment:{dispatchToCustomer:true}};
const origin = "https://brand.example.com";
const source = { origin, supplier:"A", currency:"INR", priceMode:"smart99", autoPublish:true, releaseWhenReady:true,
  cataloguePermission:{ approvedAt:new Date(), origin, supplier:"A", showPending:true } };
const raw = { name:"Sweatpants", category:"Joggers", brand:"Brand", currency:"INR",
  images:[origin+"/photo.jpg"], url:origin+"/joggers", fulfillmentReady:true, sourcePrice:1499 };
const preview = {supplier,source,raw,row:{},product:{isActive:false},job:{mode:"publish"},
  state:"blocked",reason:"A verified MRP is missing."};

test("only a deliberate, supplier- and site-specific approval can show a pending listing",()=>{
  assert.equal(mayDisplay(preview),true);
  for (const override of [
    {source:{...source,awaitingPublication:true}}, {source:{...source,supplier:"B"}},
    {source:{...source,origin:"https://other.example.com"}}, {source:{...source,cataloguePermission:{}}},
    {supplier:{...supplier,marketplaceAccount:"B"}}, {raw:{...raw,publicationRestricted:true}},
    {product:{partnerArchived:true}}, {state:"protected"}, {state:"excluded"},
    {row:{publicationHold:true}}, {row:{overrides:{unpublish:true}}}, {reason:"Exceeds MRP"},
  ]) assert.equal(mayDisplay({...preview,...override}),false);
});
test("import-only remains private across sync, and confirmed stock or price can release a system hold",()=>{
  const sync = {mode:"sync"};
  assert.equal(decide({}, {}, {...source,awaitingPublication:true},sync,"").active,false);
  assert.equal(decide({publicationState:"blocked"}, {catalogueOnly:true}, source,sync,"").active,true);
  assert.equal(decide({overrides:{unpublish:true}}, {}, source,sync,"").active,false);
  assert.throws(()=>normalized(raw,source),/stock quantity/);
  const pending = normalized(raw,source,{}, {preview:true});
  assert.equal(pending.stockPending,true);
  assert.equal(pending.fields.stock,0);
  assert.equal(normalized({...raw,stock:3},source).fields.stock,3);
});
test("Coming Soon cannot expose amounts, internal metadata, or purchase options",async()=>{
  const p={catalogueOnly:true,name:"Hoodie",price:1799,stock:1,variantPrices:[{}],availabilityOptions:[{}],supplier:"A",discount:18};
  const view=customerView(p);
  assert.equal(view.price,null);
  assert.equal(view.stock,0);
  assert.equal(view.purchasable,false);
  for(const key of ["variantPrices","availabilityOptions","supplier","discount"]) assert.ok(!(key in view));
  await assert.rejects(verifyPartnerItems([], [p]),{status:409});
});
