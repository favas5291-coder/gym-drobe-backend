"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {page, structured} = require("../utils/partner/adapters");
const {catalogueLinks} = require("../utils/partner/collectionPages");
const {facts} = require("../utils/partner/privateCatalogue");
const shop = name=>({origin:"https://"+name+".example",platform:"shopify",repairEnabled:true,currency:"INR"});
const link = id => "/products/tee-"+id;
const sitemap = ids => "<urlset>"+ids.map(id=>"<url><loc>"+link(id)+"</loc></url>").join("")+"</urlset>";
function product(id) {
  return {id, handle:"tee-"+id, title:"Tee "+id, vendor:"Tee Ltd", options:[{name:"Size",values:["S","M"]}],
    images:[{src:"https://cdn.shopify.com/tee.jpg"}],product_type:"T-shirt",
    variants:["S","M"].map((option1,i)=>({id:id*10+i,product_id:id,sku:"SKU-"+id+"-"+i,option1,
      price:i?"699.00":"599.00",price_currency:"INR",available:i===0}))};
}

function fixture(t,source,files) {
  t.mock.timers.enable({apis:["Date"],now:1700000000000});
  const log=[];
  const reader=async (_,url,types,opts)=>{
    const {pathname,origin,search}=new URL(url,source.origin);
    assert.equal(origin,source.origin);
    assert.ok(!opts || opts.anonymous);
    log.push(pathname+search);
    t.mock.timers.tick(1001);
    if (pathname==="/robots.txt") return {buffer:Buffer.from("User-agent: *\nDisallow: /p/private\n")};
    const match=pathname.match(/^\/products\/tee-(\d+)\.(json|js)$/);
    let value=files[pathname+search]??files[pathname];
    if (value===undefined && match){
      const item=product(Number(match[1]));
      value=match[2]==="json"?{product:item}:{...item,variants:item.variants.map(v=>({...v,price:Number(v.price)*100}))};
    }
    if(value instanceof Error) throw value;
    assert.notEqual(value,undefined,pathname);
    const body=typeof value==="string"?value:JSON.stringify(value);
    return {url,buffer:Buffer.from(body),type:"application/json"};
  };
  return {reader,log};
}
const run = (source,reader,cursor=null)=>page(source,cursor,reader,null,{mode:"import"});
const error=httpStatus=>Object.assign(Error("denied"),{httpStatus});
const ld = p=>'<script type="application/ld+json">'+JSON.stringify({"@type":"Product",...p})+'</script>';
const offer=(id,sku)=>ld({productID:id,sku,name:"Tee",offers:{price:"399",priceCurrency:"INR",availability:"InStock"}});

test("completed public bulk pass sends only gaps to the durable page checkpoint",async t=>{
  const source=shop("complete");
  const first=product(1), second=product(2);
  second.variants.pop();
  const files={"/products.json":{products:[first,second]}, "/sitemap.xml":sitemap([1,2,3,3])};
  const {reader,log}=fixture(t,source,files);
  const bulk=await run(source,reader);
  assert.equal(bulk.method,"bulk");
  assert.deepEqual(bulk.rows.map(v=>v.id),[1]);
  const checkpoint=JSON.parse(bulk.next);
  assert.equal(checkpoint.coverage.tickets.length,1);
  const details=await run(source,reader,JSON.stringify(checkpoint));
  assert.equal(details.method,"page");
  assert.equal(details.duplicates,3);
  assert.equal(details.recovered,2);
  assert.equal(details.total,3);
  assert.equal(details.next,null);
  assert.deepEqual(details.rows.map(v=>v.id),[2,3]);
  assert.deepEqual(details.rows[0].variants.map(v=>[v.sourcePrice,v.availability]),[["599.00",true],["699.00",false]]);
  assert.equal(log.filter(x=>x.includes("tee-1")).length,0);
  assert.equal(log.filter(x=>x.includes("tee-2")).length,2);
});

test("fully accounted bulk response ends immediately and stale identity is held on a short response",async t=>{
  const source=shop("totals");
  const files={"/products.json":{total_count:1,products:[product(4)]}};
  const {reader,log}=fixture(t,source,files);
  const clean=await run(source,reader);
  assert.equal(clean.next,null);
  assert.equal(clean.total,1);
  assert.ok(!log.includes("/sitemap.xml"));
  files["/products.json"]={total_count:3,products:[product(4),{...product(5),id:123,variants:[]}]};
  files["/sitemap.xml"]=sitemap([4,5,6]);
  const partial=await run(source,reader);
  const result=await run(source,reader,partial.next);
  assert.equal(result.skipped,1);
  assert.equal(result.reasons.identity,1);
  assert.deepEqual(result.rows.map(p=>p.id),[6]);
  assert.equal(result.total,3);
});

test("a throttled item pauses the whole reader, then retries the exact saved page",async t=>{
  const source=shop("ratelimit");
  const files={"/products.json":{products:[product(1)]},"/sitemap.xml":sitemap([2,3]),
    "/products/tee-2.json":Object.assign(Error("wait"),{retryAfterMs:60000})};
  const {reader,log}=fixture(t,source,files);
  const bulk=await run(source,reader);
  await assert.rejects(run(source,reader,bulk.next),e=>e.retryAfterMs===60000);
  assert.equal(log.at(-1),"/products/tee-2.json");
  delete files["/products/tee-2.json"];
  t.mock.timers.tick(60000);
  const resumed=await run(source,reader,bulk.next);
  assert.equal(resumed.recovered,2);
});

test("private feed preserves available candidate facts on denied or mismatched items, with no promotion",async t=>{
  const source={...shop("private"),platform:"feed",feed:"https://private.example/official.json",privateDraft:true};
  const rows=[{id:"A",sku:"A-1",name:"Tee",url:"/p/a"}, {id:"B",sku:"B-1",name:"Bag",url:"/p/private"},
    {id:"C",sku:"C-1",name:"Tee",url:"/p/c"},{id:"D",sku:"D-1",name:"Tee",url:"/p/d",sourcePrice:399,availability:true}];
  const {reader,log}=fixture(t,source,{"/official.json":{products:rows},"/p/a":offer("A","A-1"),"/p/c":offer("C","CHANGED")});
  let data=await run(source,reader);
  assert.deepEqual(data.rows.map(r=>r.id),["D"]);
  assert.equal(data.rows[0].currency,undefined);
  data=await run(source,reader,data.next);
  assert.equal(data.recovered,1);
  assert.equal(data.rows[0].sourcePrice,"399");
  data=await run(source,reader,data.next);
  assert.equal(data.recovered,0);
  assert.equal(data.rows[0].publicationRestricted,true);
  assert.equal(facts(data.rows[0],source.origin).options[0].sku,"B-1");
  assert.ok(!log.includes("/p/private"));
  data=await run(source,reader,data.next);
  assert.equal(data.recovered,0);
  assert.equal(data.skipped,2);
  assert.equal(data.rows[0].variants[0].sku,"C-1");
  assert.equal(data.rows[0].variants[0].sourcePrice,undefined);
  assert.equal(data.next,null);
});

test("a collection and individual URLs stay scoped, skip inaccessible siblings and never follow actions",async t=>{
  const source={...shop("paths"),platform:"sitemap",privateDraft:true,entryUrl:"https://paths.example/collections/gym"};
  const {reader,log}=fixture(t,source,{
    "/collections/gym":'<a href="/category/failed">restricted</a><a href="/p/1">item</a><a href="/p/1?utm_source=x">same</a>'+
      '<a href="/p/2?add-to-cart=2">cart</a><a rel="next" href="?page=2">more</a>',
    "/category/failed":error(403),"/p/1":offer("1","X")+'<a href="/p/3">similar</a>',
    "/collections/gym?page=2":'<a href="/p/2">More</a>',"/p/2":offer("2","Y")});
  let data=await run(source,reader);
  assert.equal(data.duplicates,1);
  const rows=[];
  while(data.next){data=await run(source,reader,data.next);rows.push(...data.rows)}
  assert.equal(data.skipped,1);
  assert.equal(data.reasons.http403,1);
  assert.deepEqual(rows.map(x=>x.id),["1","2"]);
  assert.ok(log.every(url=>!url.includes("add-to-cart") && !url.includes("/p/3")));
  const direct=await run({...source,entryUrl:source.origin+"/p/1"},reader);
  assert.equal(direct.rows[0].sku,"X");
  assert.equal(direct.next,null);
  assert.equal(catalogueLinks('<a rel="next" href="/%63art">',source.entryUrl,source.origin).length,0);
});

test("structured manufacturer facts retain explicit fields, no conflicting or inferred declarations",()=>{
  const input=ld({name:"Supplements",sku:"S",material:"Steel",flavour:"Chocolate",ingredients:"oats",gtin13:"1111111111111",
    additionalProperty:[{name:"Servings",value:"12"},{name:"Material",value:"Nylon"},{name:"Warnings",value:"<script>"},
    {name:"Allergens",value:"dairy"}],offers:{price:599,priceCurrency:"INR"}});
  const [row]=structured(input,"https://facts.example/p/item");
  assert.equal(row.material,undefined);
  assert.equal(row.warnings,undefined);
  assert.equal(row.servings,"12");
  assert.equal(row.flavour,"Chocolate");
  assert.equal(row.allergens,"dairy");
  assert.equal(row.ingredients,"oats");
  assert.equal(row.mrp,undefined);
});

test("private unchanged HTML is conditionally revalidated, never transferred to a live source",async t=>{
  const source={...shop("cache"),privateDraft:true,platform:"sitemap",entryUrl:"https://cache.example/p/one"};
  t.mock.timers.enable({apis:["Date"],now:1700000000000});
  const tags=[];
  async function read(s,url,types,opts) {
    t.mock.timers.tick(1001);
    if(url.endsWith("robots.txt"))return {buffer:Buffer.from("User-agent: *\nAllow: /")};
    tags.push(opts.etag);
    if(opts.etag)return {url,notModified:true,etag:opts.etag};
    return {url,etag:'"hello"',buffer:Buffer.from(offer("one","first"))};
  }
  for(let i=0;i<2;i++)assert.equal((await run(source,read)).rows[0].sku,"first");
  t.mock.timers.tick(310000);
  await run(source,read);
  await require("../utils/partner/collectionPages").readHtml({...source,privateDraft:false},source.entryUrl,read);
  assert.deepEqual(tags,[undefined,'"hello"',undefined,undefined]);
});

test("a repeated supplier continuation halts with partial coverage without growing duplicates",async t=>{
  const source={...shop("cycling"),platform:"feed",privateDraft:true,feed:"https://cycling.example/list.json"};
  const row={id:"A",name:"Bag",url:"/p/bag",availability:true,sourcePrice:399};
  const duplicate={products:[row],next:"/list.json?after=a"};
  const {reader,log}=fixture(t,source,{"/list.json":duplicate});
  const first=await run(source,reader);
  const second=await run(source,reader,first.next);
  assert.equal(first.rows.length,1);
  assert.equal(second.duplicates,1);
  assert.equal(second.reasons.repeatedPage,1);
  assert.equal(second.rows.length,0);
  assert.equal(second.next,null);
  assert.equal(log.length,3);
});
