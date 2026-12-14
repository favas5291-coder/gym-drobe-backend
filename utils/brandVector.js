"use strict";

const { SaxesParser } = require("saxes");
const sharp = require("sharp");

// Logos may use static paths, colours and geometry. Never serve an uploaded
// vector document, load linked resources or accept scripts and stylesheets.
async function brandVector(buffer) {
  const reject = () => { throw Object.assign(Error("Use a static SVG with outlined shapes or a transparent PNG."), {status:415}); };
  if (!buffer.length || buffer.length > 512 * 1024) reject();
  const xml = new TextDecoder("utf-8", { fatal:true }).decode(buffer);
  const parser = new SaxesParser();
  let count = 0, depth = 0;
  for (const event of ["doctype", "processinginstruction", "error", "cdata"]) parser.on(event, reject);
  parser.on("xmldecl", ({encoding}) => { if (encoding && !/^utf-8$/i.test(encoding)) reject(); });
  parser.on("opentag", ({name, attributes}) => {
    if (++count > 3000 || ++depth > 32) reject();
    if (depth === 1 ? name !== "svg" : !/^(path|g|circle|rect|line|polyline|polygon|ellipse|title|desc)$/.test(name)) reject();
    for (const [key,value] of Object.entries(attributes)) {
      if (key === "xmlns" && value === "http://www.w3.org/2000/svg") continue;
      if (!/^(width|height|viewBox|preserveAspectRatio|id|x|y|x1|x2|y1|y2|d|cx|cy|r|rx|ry|points|fill|fill-rule|fill-opacity|stroke|stroke-width|stroke-linecap|stroke-linejoin|opacity|transform|version|role|aria-label)$/.test(key)) reject();
      if (/(?:url\s*\(|[:;\\/])/i.test(value)) reject();
    }
  });
  parser.on("closetag", () => { depth--; });
  parser.write(xml).close();
  if (!count || depth) reject();
  const bytes = await sharp(Buffer.from(xml), {limitInputPixels:12000000})
    .resize({width:320,height:120,fit:"contain",background:"#00000000"})
    .webp({lossless:true}).toBuffer();
  return { mime:"image/webp", base64:bytes.toString("base64") };
}

module.exports = brandVector;
