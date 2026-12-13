"use strict";

// A decimal dot is unsafe in Mongo paths. Represent numeric decimal
// labels consistently at import, photo assignment and checkout.
const variantLabel = (value) =>
  typeof value === "string"
    ? value.replace(/(?<=\d)\.(?=\d)/g, "\u2024")
    : value;
function text(value) {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim().replace(/\s+/g, " ")
    : "";
}
function optionNames(attributes) {
  return (Array.isArray(attributes) ? attributes : []).map((o) => ({
    name: text(o?.name).toLowerCase(),
    value: o?.value ?? o?.option,
  }));
}

// Keep the source's declared order even when a variation returns attributes
// in a different order. Missing or wildcard axes must hold this item only.
function selections(input, expected = input.map((o) => o.name)) {
  const byName = new Map(input.map((o) => [o.name, text(o.value)]));
  const invalid =
    input.length !== expected.length ||
    byName.size !== expected.length ||
    new Set(expected).size !== expected.length ||
    expected.some((name) => !name || !byName.get(name));
  const options = expected
    .map((name) => ({ name, value: byName.get(name) }))
    .filter((o) => !(o.name === "title" && o.value === "Default Title"));
  const secondary =
    options.find((o) => /^colou?r$/.test(o.name)) ||
    options.find((o) => /^(?:flavou?r|style|material)$/.test(o.name));
  const primary = options.filter((o) => o !== secondary);
  const size = primary.length !== 1 ? "Option" : label(primary[0].name);
  const color =
    secondary?.name === "material"
      ? "Material"
      : secondary?.name === "style"
        ? "Style"
        : /^flavou?r$/.test(secondary?.name)
          ? "Flavour"
          : "Colour";
  const sizeValue = variantLabel(primary.map((o) => o.value).join(" / "));
  const colorValue = variantLabel(secondary?.value || "");
  return {
    size: sizeValue,
    color: colorValue,
    invalid: invalid || sizeValue.length > 50 || colorValue.length > 80,
    labels: { size: primary.length ? size : "Size", color },
  };
}
function label(name) {
  if (/^(?:pack|quantity|pack size|number of packs)$/.test(name))
    return "Pack size";
  if (/^(?:capacity|ml|volume|millilitres?)$/.test(name)) return "Capacity";
  if (/^(?:net weight|weight|grams?|kg)$/.test(name)) return "Weight";
  if (name === "length") return "Length";
  return /size|^uk$/.test(name) ? "Size" : "Option";
}
module.exports = { selections, optionNames, variantLabel };
