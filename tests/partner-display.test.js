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
test("Price verification previews cannot expose amounts, internal metadata, or purchase options",async()=>{
  const p={catalogueOnly:true,name:"Hoodie",price:1799,stock:1,variantPrices:[{}],availabilityOptions:[{}],supplier:"A",discount:18};
  const view=customerView(p);
  assert.equal(view.price,null);
  assert.equal(view.stock,0);
  assert.equal(view.purchasable,false);
  for(const key of ["variantPrices","availabilityOptions","supplier","discount"]) assert.ok(!(key in view));
  await assert.rejects(verifyPartnerItems([], [p]),{status:409});
});

test("display-only source stock is independent from local quantities, expiry and sales", () => {
  const { syncPreview } = require("../utils/partner/storeVisibility");
  const product = { catalogueOnly:true, stock:0, sizes:["S","M","L","XL"], colors:["Blue"] };
  const fields = { variantPrices: product.sizes.map(size=>({size, color:"Blue"})) };
  const values = {
    product, fields, source: { ...source, syncStock:true, interval:5 },
    display:true, mrpVerified:false,
    raw:{ variants:[{availability:true}, {availability:true, stock:0}, {stock:10}, {}] },
    row:{lastVerified:new Date(Date.now()-3600000)}, job:{},
  };
  syncPreview(values);
  product.previewStatus.options[0].sourcePrice = 999;
  const view = customerView(product);
  assert.equal(view.previewStatus.pending,undefined);
  assert.deepEqual(view.previewStatus.options.map(v=>v.state), ["available","sold","available","unknown"]);
  assert.equal(view.previewStatus.options[0].sourcePrice,undefined);
  assert.equal(view.purchasable,false);
  assert.equal(view.stock,0);
  assert.equal(view.stockStatus,"unavailable");
  syncPreview({...values, job:{existingOnly:true}, mrpVerified:true});
  assert.deepEqual(customerView(product).previewStatus,{expires:0,options:[]});
  syncPreview({...values,display:false});
  assert.equal(product.previewStatus,undefined);
});

test("Shopify and WooCommerce deferred offers never grant a status-only purchase", async () => {
  const { shopify, woo, liveProduct } = require("../utils/partner/adapters");
  const { availabilityOnly } = require("../utils/partner/inventory");
  const { stock } = require("../utils/partner/product");
  const c = { ...source, platform:"shopify", repairEnabled:true, statusSales:true };
  const item = { id:1, title:"Hoodie", handle:"hoodie", vendor:"Brand", product_type:"Hoodies",
    images:[{src:origin+"/hoodie.jpg"}], variants:[{id:2, available:true, price:599, price_currency:"INR"}] };
  const option = extra => shopify({...item, variants:[{...item.variants[0], ...extra}]}, c);
  for (const [extra, state] of [
    [{inventory_policy:"continue"}, "unknown"],
    [{inventory_policy:"continue", inventory_quantity:0}, "backorder"],
    [{inventory_policy:"continue", inventory_quantity:-2}, "backorder"],
    [{preorder:true}, "preorder"],
    [{availability:"https://schema.org/PreOrder"}, "preorder"],
  ]) {
    const raw = option(extra);
    const v = raw.variants[0];
    assert.equal(v.stockRestriction,state);
    assert.equal(stock(v),0);
    assert.equal(availabilityOnly(raw).options[0].available,false);
    const {fields} = normalized(raw, c);
    assert.equal(fields.stock,0);
    assert.equal(fields.availabilityOptions?.[0]?.remaining ?? 0,0);
    const previewProduct = {catalogueOnly:true};
    require("../utils/partner/storeVisibility").syncPreview({ product:previewProduct, source:c, fields, raw, display:true, job:{}, first:true });
    assert.equal(customerView(previewProduct).previewStatus.options[0].state,state);
  }
  assert.equal(stock(option({inventory_policy:"continue",inventory_quantity:4}).variants[0]),4);
  assert.equal(normalized(option({}),c).fields.availabilityOptions[0].remaining,1);
  assert.equal(stock(woo({stock_status:"onbackorder",stock_quantity:8},c)),0);
  const live = await liveProduct(c, {source:option({inventory_policy:"continue"})}, async (_,url) => ({
    buffer: Buffer.from(JSON.stringify(url.endsWith(".js") ?
      {id:item.id, variants:[{id:2,price:59900,available:true}]} :
      {product:{...item,variants:[{...item.variants[0],inventory_policy:"continue"}]}}))
  }));
  assert.equal(live.variants[0].availability,false);
});

test("only the private snapshot may contain a proposed amount", () => {
  const {syncPreview}=require("../utils/partner/storeVisibility");
  const product={catalogueOnly:true,price:777};
  const fields={variantPrices:[{color:"Sky",size:"M",customerUnitAmount:69900,mrpUnitAmount:null}]};
  const input={product,fields,source:{...source,syncStock:true},display:true,allowEstimate:true,
    raw:{variants:[{availability:true,saleEnd:new Date(Date.now()+60000).toISOString()}]},row:{},job:{}};
  syncPreview(input);
  const card=customerView(product);
  assert.equal(card.price,null);
  assert.equal(card.purchasable,false);
  assert.equal(product.previewStatus.options[0].estimatePaise,69900);
  assert.doesNotMatch(JSON.stringify(card),/estimate|69900|pending/i);
  product.previewStatus.estimateUntil=1;
  assert.equal(customerView(product).previewStatus.options[0].estimatePaise,undefined);
  fields.variantPrices[0].mrpUnitAmount=65000;
  syncPreview(input);
  assert.equal(customerView(product).previewStatus.options[0].estimatePaise,undefined);
});
