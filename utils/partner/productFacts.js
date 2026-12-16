"use strict";

// Accept explicit, bounded, scalar fields, never arbitrary catalogue keys,
// markup, price claims from prose, or variant guesses from product names.
const names = {
  material:"material", fabric:"material", fit:"fit", dimensions:"dimensions", weight:"weight",
  "net weight":"weight", "pack size":"pack", pack:"pack", flavour:"flavour", flavor:"flavour",
  "care instructions":"care", care:"care", "size guide":"sizeGuide", "size chart":"sizeGuide",
  "return policy":"returnPolicy", ingredients:"ingredients", servings:"servings",
  "servings per container":"servings", "servings per pack":"servings", allergens:"allergens", warnings:"warnings",
  "serving size":"servingSize", "nutrition per serving":"nutritionPerServing",
  "nutrition per 100 g":"nutritionPer100g", "nutrition per 100g":"nutritionPer100g",
  "net weight unit":"weightUnit", "pack count":"pack", "shipping weight":"shippingWeight",
  "usage instructions":"usage", usage:"usage", storage:"storage", "storage instructions":"storage",
  manufacturer:"manufacturer", importer:"importer", warranty:"warranty",
};
function scalar(v) {
  if (typeof v === "string") return v.trim().replace(/\s+/g," ").slice(0,500);
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}
function facts(record) {
  const result = {}, conflicts = new Set();
  function put(label, value) {
    const name = scalar(label).toLowerCase().replaceAll("_"," ");
    if (!Object.hasOwn(names,name)) return;
    const key = names[name];
    const text = scalar(value);
    if (!text || /[<>]/.test(text) || conflicts.has(key)) return;
    if (result[key] && result[key] !== text) {
      delete result[key];
      conflicts.add(key);
    } else result[key] = text;
  }
  for (const field of ["material","fit","dimensions","ingredients","servings","allergens","warnings","care_instructions","return_policy",
    "serving_size","servings_per_pack","nutrition_per_serving","nutrition_per_100g","net_weight","net_weight_unit",
    "pack_count","shipping_weight","usage","usage_instructions","storage","storage_instructions","manufacturer","importer","warranty"]) {
    put(field,record[field]);
    const camel=field.replace(/_([a-z0-9])/g, (_,letter)=>letter.toUpperCase());
    if (camel !== field) put(field,record[camel]);
  }
  if (record.additionalProperty) for (const item of [].concat(record.additionalProperty).slice(0,50))
    put(item?.name,item?.value);
  return result;
}
function axes(fields) {
  const selected = {};
  for (const { name, value } of fields) {
    const key = name.toLowerCase();
    if (!Object.hasOwn(names,key)) continue;
    const field = names[key];
    if (["weight","pack","flavour"].includes(field) && scalar(value)) selected[field] = scalar(value);
  }
  return selected;
}
module.exports={facts,axes};
