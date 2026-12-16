"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {extractProduct}=require("../utils/partner/collectionPages");
const {structured}=require("../utils/partner/adapters");
const {facts}=require("../utils/partner/privateCatalogue");
const origin="https://www.muscleblaze.com";
const url=origin+"/sv/example/SP-888";
function fixture(){
  const axes=[{nm:"fl",dis_nm:"Flavour"},{nm:"wt",dis_nm:"Weight"}];
  const values=[["Mint","1 kg"],["Mint","2 kg"],["Berry","2 kg"]].map(([fl,wt],i)=>({
    varDtls:{sv_id:i+1,navKey:"VRNT-"+(i+1),urlFragment:"/example/SP-888",ordrEnbld:true,
      attrKeyVsValue:{fl,wt},oos:i===1,offer_pr:100+i,mrp:200+i,selected:i===0}
  }));
  return {sp_id:888,id:1,navKey:"VRNT-1",spName:"Example",brName:"MuscleBlaze",catName:"Isolate",
    selAttr1:{fl:"Mint",wt:"1 kg"},urlFragment:"/example/SP-888",offer_pr:100,mrp:200,oos:false,
    attr:axes,availVarTree:[{values}]};
}
const load=results=>extractProduct('<script type="application/ld+json">'+JSON.stringify({
  "@type":["Product","DietarySupplement"],name:"Example",brand:{name:"MuscleBlaze"},sku:"VRNT-1",
  offers:{price:100,priceCurrency:"INR",url,availability:"https://schema.org/InStock"}
})+'</script><script id="__NEXT_DATA__" type="application/json">'+JSON.stringify({
  props:{pageProps:{data:{results},unrelated:"Never copy"}}
})+'</script>MRP: <span>₹200</span>',url,{origin},structured);
test("official product schema keeps real combinations and never shares an MRP across flavours",async()=>{
  const sample=fixture();
  delete sample.availVarTree[0].values[2].varDtls.mrp;
  const [item]=await load(sample);
  assert.equal(item.publicationRestricted,true);
  assert.equal(item.id,"SP-888");
  const record=facts(item,origin);
  assert.deepEqual(record.options.map(o=>[o.flavour,o.weight,o.mrp,o.availability]),
    [["Mint","1 kg",200,true],["Mint","2 kg",201,false],["Berry","2 kg",undefined,true]]);
  assert.ok(!JSON.stringify(record).includes("Never copy"));
});
test("misidentified, stale and contradictory supplement offers fail closed",async()=>{
  for(const update of [{navKey:"VRNT-8"},{mrp:300},{oos:true},{sp_id:1},{offer_pr:101},{brName:"Unrelated"}])
    await assert.rejects(load({...fixture(),...update}),/Unmatched/);
  const changed=fixture();
  changed.availVarTree[0].values[0].varDtls.offer_pr=400;
  await assert.rejects(load(changed),/Conflicting/);
});
