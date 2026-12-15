"use strict";

// Local-only operator tool. Uses the importer template and never accesses
// MongoDB, the supplier's store, third party OCR services or live listings.
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile, spawnSync } = require("node:child_process");
const Papa = require("papaparse");
const sharp = require("sharp");
const { label } = require("../utils/partner/mrp");

function identifiers(csv) {
  const data = Papa.parse(csv, {
    delimiter: ",",
    header: true,
    skipEmptyLines: "greedy",
  });
  if (
    data.errors.length ||
    Object.keys(data.meta.renamedHeaders || {}).length ||
    !data.meta.fields.includes("Product ID") ||
    !data.meta.fields.includes("Variant ID") ||
    !data.meta.fields.includes("MRP") ||
    data.data.length > 50000
  )
    throw Error(
      "Use the GymDrobe supplier CSV template, with up to 50,000 rows.",
    );
  const keys = new Map();
  const variants = new Set();
  for (const row of data.data) {
    const variant = row["Variant ID"]?.trim();
    if (variant && variants.has(variant)) throw Error("Duplicate variant ID in template.");
    if (variant) variants.add(variant);
    for (const type of ["SKU", "Barcode"]) {
      const value = row[type]?.trim().toUpperCase();
      if (!value) continue;
      const id = type + " " + value;
      keys.set(id, keys.has(id) ? null : row);
    }
  }
  return keys;
}

function candidate(text, keys) {
  // Never use filename, fuzzy matching, or a product-wide fallback when
  // a particular colour/size could be the one pictured.
  const found = [
    ...text.matchAll(
      /^\s*(SKU|Barcode|GTIN|EAN)\s*[:#-]?\s*([A-Z0-9][A-Z0-9._/-]{2,99})[ \t]*$/gim,
    ),
  ];
  if (!found.length) return null;
  const rows = new Set(
    found.map(([, type, value]) =>
      keys.get(
        (/^sku$/i.test(type) ? "SKU " : "Barcode ") + value.toUpperCase(),
      ),
    ),
  );
  const row = [...rows][0];
  if (
    rows.size !== 1 ||
    !row ||
    !row["Product ID"] ||
    !row["Variant ID"] ||
    row.MRP
  )
    return null;
  const price = label(text);
  return price ? { row, price } : null;
}
function recognize(bytes, mode) {
  // Tesseract waits for EOF on stdin. Explicitly close the binary input
  // while draining stdout and stderr so neither pipe can block recognition.
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error("Package text recognition failed."));
    const child = execFile(
      "tesseract",
      ["stdin", "stdout", "-l", "eng", "--psm", String(mode)],
      {
        encoding: "utf8",
        timeout: 15000,
        maxBuffer: 100000,
        env: { ...process.env, OMP_THREAD_LIMIT: "1" },
      },
      (error, text) => (error ? fail() : resolve(text)),
    );
    child.stdin.on("error", fail);
    child.stdin.end(bytes);
  });
}
async function extract(file, keys, read = recognize) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > 8_000_000)
    throw Error("Supply an image up to 8 MB.");
  const data = await fs.readFile(file);
  if (!["ffd8ff", "89504e"].includes(data.subarray(0, 3).toString("hex")))
    throw Error("Use JPEG or PNG packaging photographs.");
  const picture = await sharp(data, { limitInputPixels: 20_000_000 })
    .rotate()
    .resize(2200, 2200, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "white" })
    .greyscale()
    .normalize()
    .png()
    .toBuffer();
  const first = candidate(await read(picture, 6), keys);
  const second = first && candidate(await read(picture, 11), keys);
  return second && first.row === second.row && first.price === second.price
    ? first
    : null;
}
async function main([csv, dir, out]) {
  if (!csv || !dir || !out)
    throw Error(
      "Specify a template CSV, package photo directory and new output CSV.",
    );
  if ((await fs.stat(csv)).size > 12_000_000)
    throw Error("Split the CSV into smaller files.");
  const keys = identifiers(await fs.readFile(csv, "utf8"));
  const files = (await fs.readdir(dir)).filter((f) =>
    /\.(?:jpe?g|png)$/i.test(f),
  );
  if (!files.length || files.length > 2500)
    throw Error("Supply 1 to 2,500 package photos per batch.");
  if (
    spawnSync("tesseract", ["--list-langs"], {
      encoding: "utf8",
      timeout: 5000,
    }).stdout?.match(/^eng\s*$/m) == null
  )
    throw Error("Install Tesseract and its English language data.");
  const rows = [
    [
      "Product ID",
      "Variant ID",
      "SKU",
      "Product",
      "Option",
      "Package photo",
      "Suggested INR",
      "MRP",
    ],
  ];
  let failed = 0;
  for (const filename of files) {
    const result = await extract(path.join(dir, filename), keys).catch(() => {
      failed++;
      return null;
    });
    const r = result?.row;
    rows.push([
      r?.["Product ID"],
      r?.["Variant ID"],
      r?.SKU,
      r?.Product,
      r?.Option,
      filename,
      result?.price,
      "",
    ]);
  }
  // Leave MRP blank until a person has checked the label and variant.
  await fs.writeFile(
    out,
    "\ufeff" +
      Papa.unparse(rows, { quotes: true, escapeFormulae: /^[\s]*[=+@-]/ }),
    { flag: "wx", mode: 0o600 },
  );
  console.log(
    "Photos checked",
    files.length,
    "Suggestions",
    rows.filter((r) => typeof r[6] === "number").length,
    "Failed checks",
    failed,
  );
}
if (require.main === module)
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { identifiers, candidate, extract };
