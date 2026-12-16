"use strict";
const { facts } = require("./privateCatalogue");

// Store only a layout fingerprint and approved destination keys. Supplier
// headers, rejected cells and arbitrary column names never enter the mapping.
const destinations = new Set(["","name","url","productId","brand","category","currency",
  "variantId","sku","barcode","size","color","flavour","weight","weightUnit","pack",
  "stock","sourcePrice","regularPrice","mrp","optionUrl","ingredients","allergens",
  "servingSize","servings","nutritionPerServing","nutritionPer100g","warnings","usage",
  "storage","manufacturer","importer","shippingWeight","warranty","material","fit",
  "dimensions","care","sizeGuide","returnPolicy"]);
function validatedMapping(value) {
  const { layout, columns }=value || {};
  if (typeof layout!=="string" || !/^[a-f0-9]{64}$/.test(layout) || !Array.isArray(columns) ||
      columns.length>100 || !columns.every(field=>destinations.has(field)) ||
      !["name","url"].every(k=>columns.includes(k))) return null;
  const mapped=columns.filter(Boolean);
  if (mapped.length!==new Set(mapped).size) return null;
  return {layout,columns};
}

// Stage a whitelist of private facts only. The file path performs no HTTP
// requests and never attests that any price or stock value is verified.
function validateRows(input,origin) {
  const rows=[], rejected=[];
  input.forEach((raw,index)=>{
    const row=index+1;
    try {
      const {url,externalId:id,facts:info,options:variants}=facts(raw,origin);
      if ((info.currency && info.currency!=="INR") || variants.some(option=>
        (option.currency && option.currency!=="INR") ||
        (option.stock!=null && !/^\d{1,7}$/.test(String(option.stock))) ||
        ["sourcePrice","regularPrice","mrp"].some(key=>option[key]!=null &&
          (!/^\d{1,8}(\.\d{1,2})?$/.test(String(option[key])) || Number(option[key])<=0)))) {
        rejected.push({row,reason:"Check the INR currency, stock quantity and positive rupee values."});
        return;
      }
      rows.push({url,id,...info,variants});
    } catch {
      rejected.push({row,reason:"Check the product name, options, data size and public brand links."});
    }
  });
  return {rows,rejected};
}

// Only stable reason codes and source row numbers are saved for the private
// correction report. Never store the content of a rejected cell.
const issues = new Set(["invalid","link","columns","text","name","option","currency","stock",
  "price","product","duplicate","conflict"]);
const rowNumber=n=>Number.isInteger(n) && n>=2 && n<=10001;
function readCorrections({lines,corrections=[]}, input, rejected) {
  if (!Array.isArray(corrections) || corrections.length>10000 || corrections.some(pair=>
    !Array.isArray(pair) || pair.length!==2 || !rowNumber(pair[0]) || !issues.has(pair[1]))) return null;
  if (lines===undefined) return {corrections};
  if (!Array.isArray(lines) || lines.length!==input.length || lines.some((list,i)=>
    !Array.isArray(list) || list.length!==(input[i].variants?.length || 1) || list.some(n=>!rowNumber(n)))) return null;
  const indices=[...lines.flat(),...corrections.map(pair=>pair[0])];
  if (indices.length>10000 || indices.length!==new Set(indices).size) return null;
  const skip=new Set(rejected.map(item=>item.row-1));
  return {
    corrections:[...corrections,...[...skip].flatMap(i=>lines[i].map(row=>[row,"invalid"]))],
    lines:lines.filter((_,index)=>!skip.has(index)),
  };
}
module.exports={validatedMapping,validateRows,readCorrections};
