"use strict";

// Read only the option labels and offer facts embedded in a public product
// page. No script execution, follow-up API requests or customer state.
const { selections } = require("./selection");
const { amount } = require("./mrp");
const site = "https://www.muscleblaze.com";
const clean = v => typeof v==="string" && !/[<>\u0000-\u001f]/.test(v) ? v.trim().slice(0,150) : "";
function options(tree, result=[], depth=0) {
  if(!Array.isArray(tree) || depth>6) throw Error("Cannot verify variant structure.");
  for (const node of tree) {
    if (!Array.isArray(node?.values)) throw Error("Cannot verify variant values.");
    for(const entry of node.values) {
      if(entry.varDtls) result.push(entry.varDtls);
      if(entry.childAttrs?.length) options(entry.childAttrs,result,depth+1);
      if(result.length>1000) throw Error("Cannot verify large variant set.");
    }
  }
  return result;
}
function extract(html,url,rows) {
  const location=new URL(url);
  if(location.origin!==site || !/^\/sv\/[^/]+\/SP-\d+$/i.test(location.pathname)) return rows;
  const json=html.match(/<script\b(?=[^>]*\bid=["']__NEXT_DATA__["'])(?=[^>]*\btype=["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/i);
  const product=rows[0];
  if(!json || rows.length!==1 || product.currency!=="INR" || product.unsupported)
    throw Error("Cannot verify product structure.");
  const data=JSON.parse(json[1])?.props?.pageProps?.data?.results;
  if(!data || !Number.isSafeInteger(data.sp_id) || !location.pathname.endsWith("/SP-"+data.sp_id) ||
     "/sv"+data.urlFragment!==location.pathname || !clean(data.spName) || !clean(data.brName) ||
     data.brName!==product.brand || !Number.isSafeInteger(data.id) || data.navKey!=="VRNT-"+data.id ||
     data.navKey!==product.sku || data.offer_pr!==Number(product.sourcePrice) ||
     typeof data.oos!=="boolean" || product.availability!==!data.oos || !Array.isArray(data.attr))
    throw Error("Unmatched product identity or price.");
  const axes=data.attr.map(a=>({key:clean(a.nm), name:clean(a.dis_nm).toLowerCase()}));
  const known=new Set(), pairs=new Set(),variants=[];
  const leaves=options(data.availVarTree);
  if(!leaves.length || !axes.length || new Set(axes.map(a=>a.key)).size!==axes.length)
    throw Error("Cannot verify variant axes.");
  let selected;
  for(const v of leaves) {
    // The same switcher sometimes links to other products. Import those
    // separately at their own canonical addresses.
    if(v.urlFragment!==data.urlFragment) continue;
    if(!Number.isSafeInteger(v.sv_id) || v.navKey!=="VRNT-"+v.sv_id || !v.attrKeyVsValue ||
       Object.keys(v.attrKeyVsValue).length!==axes.length || known.has(v.navKey))
      throw Error("Conflicting variant identity.");
    const attrs=axes.map(a=>({name:a.name,value:clean(v.attrKeyVsValue[a.key])}));
    const choice=selections(attrs);
    const pair=JSON.stringify([choice.color,choice.size]);
    if(choice.invalid || pairs.has(pair)) throw Error("Conflicting variant attributes.");
    const item={id:v.navKey,sku:v.navKey,size:choice.size,color:choice.color,currency:"INR"};
    for(const a of attrs){
      if(/^flavou?r$/.test(a.name)) item.flavour=a.value;
      if(/^(net )?weight$/.test(a.name)) item.weight=a.value;
      if(/^(bar per box|pack count|quantity|pack size)$/.test(a.name)) item.pack=a.value;
    }
    try {
      item.sourcePrice=amount(v.offer_pr);
      if(v.mrp!=null) item.mrp=amount(v.mrp);
    } catch {throw Error("Cannot verify variant prices.");}
    if(item.mrp && item.sourcePrice>item.mrp) throw Error("Conflicting variant prices.");
    if(typeof v.oos==="boolean" && (v.oos || v.ordrEnbld===true)) item.availability=!v.oos;
    if(v.selected===true) {
      if(selected || data.navKey!==item.id || data.offer_pr!==item.sourcePrice ||
          data.oos!==v.oos || (data.mrp!=null && data.mrp!==item.mrp) ||
          axes.some(a=>clean(data.selAttr1?.[a.key])!==clean(v.attrKeyVsValue[a.key])))
        throw Error("Unmatched product selection.");
      const label=html.match(/MRP:\s*<span[^>]*>₹([\d,.]+)<\/span>/);
      if(label && Number(label[1].replaceAll(",",""))!==item.mrp) throw Error("Conflicting variant label.");
      selected=choice;
    }
    known.add(v.navKey); pairs.add(pair); variants.push(item);
  }
  if(!selected) throw Error("Unmatched product variant.");
  // No per-item declaration, description, comparison value or live stock
  // count from the default choice can become a shared variant value.
  return [{id:"SP-"+data.sp_id,name:clean(data.spName),brand:data.brName,category:clean(data.catName),
    url, currency:"INR", variants,optionLabels:selected.labels,publicationRestricted:true,
    images:[], sourceFormat:"public-option-tree"}];
}
module.exports={extract};
