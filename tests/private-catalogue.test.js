const assert = require("node:assert/strict");
const {test} = require("node:test");
const {address, facts, failure, retrieve}=require("../utils/partner/privateCatalogue");
const origin="https://catalogue.example";
test("draft addresses cannot include credentials, private IPs, shopping actions or different sellers",()=>{
 for(const bad of ["https://x:y@example.test/","https://127.0.0.1/","https://example.com/a","/p?token=a","/checkout/cart","http://catalogue.example/a"])
   assert.throws(()=>address(bad,origin));
 assert.equal(address("/p/?utm_source=ad&variant=7",origin),origin+"/p?variant=7");
});
test("drafts store separate unverified option facts and discard controls and unlicensed copy",()=>{
 const row=facts({url:"/item",id:1,name:"Top",images:["x"],autoPublish:true,description:"a",variants:[
   {sku:"ABC",size:"XS",sourcePrice:300,regularPrice:700,stock:0,verified:true,available:true},
   {sku:"XYZ",size:"M",mrp:900,weight:"500g",flavour:"Plain",url:"/item?variant=4"}]},origin);
 assert.deepEqual(row.facts,{name:"Top"});
 assert.deepEqual(row.options[0],{sku:"ABC",size:"XS",sourcePrice:300,regularPrice:700,stock:0});
 assert.equal(row.options[1].url,origin+"/item?variant=4");
 assert.equal(row.options[1].mrp,900);
 assert.throws(()=>facts({name:"Bad",url:"/bad",variants:[{url:"https://else.example/path"}]},origin));
});
test("access refusal stops automated reads, transient delays honor Retry-After and stop after bounded attempts",()=>{
 assert.equal(failure({httpStatus:403},1).status,"blocked");
 assert.ok(failure({httpStatus:429,retryAfterMs:600000},1).due>=Date.now()+599900);
 assert.equal(failure({httpStatus:502},4).status,"blocked");
});
test("private feeds use robots rules before fetching and never send supplier authentication",async()=>{
 const calls=[];
 await assert.rejects(()=>retrieve({origin,entry:origin+"/catalogue.xml",kind:"feed"}, async(s,url,types,opts)=>{
   calls.push(url);
   assert.equal(s.credential,undefined);
   assert.equal(opts.anonymous,true);
   return {buffer:Buffer.from("User-agent: *\nDisallow: /catalogue.xml\n")};
 }),/robots/);
 assert.deepEqual(calls,[origin+"/robots.txt"]);
});
test("newly advertised feeds and their continuation links stay public and read-only",async()=>{
 const adapters=require("../utils/partner/adapters");
 const source={origin:"https://discovery.example",credential:"unused-private-value"};
 const reader=async (s,url,types,options)=>{
   assert.equal(options.anonymous,true);
   const path=new URL(url).pathname;
   if(path==="/robots.txt")return {buffer:Buffer.from("User-agent: *\nAllow: /\n")};
   if(path==="/")return {buffer:Buffer.from('<link rel="product-feed" href="/checkout">')};
   assert.equal(path,"/catalogue");
   return {type:"application/json",buffer:Buffer.from('{"products":[]}')};
 };
 await assert.rejects(()=>adapters.detect(source,reader),/public catalogue/);
 const detected={...source,feed:source.origin+"/catalogue",platform:"feed",discoveredFeed:true};
 assert.deepEqual((await adapters.page(detected,null,reader)).rows,[]);
 await assert.rejects(()=>adapters.page(detected,source.origin+"/cart",reader),/public catalogue/);
});

test("spreadsheet imports keep exact option label facts and skip unsafe rows independently",()=>{
 const {validateRows,validatedMapping}=require("../utils/partner/catalogueUpload");
 const layout="0".repeat(64);
 const mapping={layout,columns:["name","url","sku","","weightUnit"]};
 assert.deepEqual(validatedMapping({...mapping,other:"untrusted"}),mapping);
 for(const columns of [["name","sku"],["url","name","name"],["url","name","autoPublish"]])
   assert.equal(validatedMapping({layout,columns}),null);
 const product={url:"/a",id:"001",name:"Supplement",autoPublish:true,
   variants:[{sku:"00023",weight:"500",weightUnit:"g",ingredients:"Berry",nutritionPer100g:"23 g protein",
     stock:"",verified:true,autoPublish:true,servingSize:"50g",url:"/a?variant=3"}]};
 const {rows,rejected}=validateRows([product,{...product,url:"https://other.example/x"},
   {...product,variants:[{sku:"1",stock:"-2"}]},{...product,variants:[{sku:"2",mrp:0}]}],origin);
 assert.equal(rows.length,1);
 assert.deepEqual(rejected.map(r=>r.row),[2,3,4]);
 assert.deepEqual(rows[0],{id:"001",url:origin+"/a",name:"Supplement",
   variants:[{sku:"00023",weight:"500",weightUnit:"g",ingredients:"Berry",nutritionPer100g:"23 g protein",
     servingSize:"50g",url:origin+"/a?variant=3"}]});
 const {facts:label}=require("../utils/partner/productFacts");
 assert.deepEqual(label({net_weight:"2 kg",shippingWeight:"2.4 kg",servingSize:"30 g",
   nutrition_per_serving:"20 g protein",importer:"India Inc",usage:"1 scoop",
   additionalProperty:[{name:"Nutrition per 100 g",value:"66 g protein"}]}),
   {weight:"2 kg",shippingWeight:"2.4 kg",servingSize:"30 g",nutritionPerServing:"20 g protein",
    importer:"India Inc",usage:"1 scoop",nutritionPer100g:"66 g protein"});
});

test("private correction reports keep only source line numbers and known repair codes",()=>{
 const {readCorrections}=require("../utils/partner/catalogueUpload");
 const input=[{variants:[{},{}]},{}], lines=[[2,3],[5]];
 assert.deepEqual(readCorrections({lines,corrections:[[4,"link"]]},input,[{row:2}]),
   {lines:[[2,3]],corrections:[[4,"link"],[5,"invalid"]]});
 for(const corrections of [[[5,"link"]],[[0,"stock"]],[[4,"secret=token"]],[[4,"invalid","value"]]])
   assert.equal(readCorrections({lines,corrections},input,[]),null);
});
