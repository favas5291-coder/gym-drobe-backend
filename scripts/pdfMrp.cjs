"use strict";

// Offline review aid. Keep extracted values out of every uploadable price
// field. A text layer alone cannot authenticate a supplier or a declaration.
const fs = require("node:fs/promises");
const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const Papa = require("papaparse");
const { identifiers } = require("./packageMrp.cjs");
const { amount, isMrpField } = require("../utils/partner/mrp");
const { validGtin } = require("../utils/marketing/feed");

async function extract(bytes) {
  if (bytes.subarray(0, 5).toString() !== "%PDF-")
    throw Error("Supply a PDF price list.");
  // No shell, filename arguments, links or remote fetches.
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error("Cannot safely read the PDF. Request a supplier CSV."));
    const child = execFile(
      "pdftotext", ["-layout", "-enc", "UTF-8", "-", "-"],
      { encoding: "utf8", maxBuffer: 5_000_000, timeout: 15000 },
      (error, stdout, stderr) => {
        if (error?.code === "ENOENT") return reject(Error("Install Poppler pdftotext."));
        if (error || stderr.trim()) return fail();
        resolve(stdout);
      },
    );
    child.stdin.on("error", fail);
    child.stdin.end(bytes);
  });
}

function draft(csv, text) {
  const keys = identifiers(csv);
  const seen = new Set();
  const pages = text.split("\f");
  if (pages.length > 1 && !pages.at(-1).trim()) pages.pop();
  const rows = [[
    "Product ID", "Variant ID", "SKU", "Barcode", "Product", "Option",
    "PDF page", "Suggested INR", "MRP",
  ]];
  let header;
  for (const [page, content] of pages.entries()) {
    const lines = content.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const columns = lines.shift()?.split(/ {2,}/) || [];
    const price = columns.at(-1);
    const fields = columns.slice(0, -1).map(name =>
      /^(?:Barcode|GTIN|EAN)$/i.test(name) ? "Barcode" : name);
    if (!lines.length || !fields.length || new Set(fields).size !== fields.length ||
        fields.some(f => f !== "SKU" && f !== "Barcode") ||
        !isMrpField(price) || !/(?:\((?:INR|₹)\)|\bINR)$/i.test(price) ||
        (header && header !== columns.join("\t")))
      throw Error("Expected a repeated SKU or barcode and MRP (INR) table on page " + (page + 1));
    header = columns.join("\t");
    for (const [index, line] of lines.entries()) {
      const cells = line.split(/ {2,}/);
      const at = " on page " + (page + 1) + ", row " + (index + 1);
      if (cells.length !== columns.length || line.length > 500)
        throw Error("Check table columns" + at);
      const matches = fields.map((f, i) => keys.get(f + " " + cells[i].toUpperCase()));
      const row = matches[0];
      if (!row || matches.some((r, i) => r !== row || r[fields[i]] !== cells[i]) ||
          !/^p_[A-Za-z0-9_:/-]{1,180}$/.test(row["Product ID"]) ||
          !/^v_[A-Za-z0-9_:/-]{1,180}$/.test(row["Variant ID"]) ||
          row["Variant ID"] === "v_undefined" || row.MRP ||
          (row.Currency && row.Currency !== "INR") ||
          (row.Barcode && !validGtin(row.Barcode)) ||
          (row.SKU && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(row.SKU)))
        throw Error("Unmatched or ambiguous variant" + at);
      if (seen.has(row)) throw Error("Repeated variant" + at);
      seen.add(row);
      let value;
      try {
        value = amount(cells.at(-1));
        if (value >= 1e8) throw Error();
      } catch {
        throw Error("Invalid INR amount" + at);
      }
      rows.push([
        row["Product ID"], row["Variant ID"], row.SKU, row.Barcode, row.Product,
        row.Option || [row.Colour, row.Size].filter(Boolean).join(" / "),
        page + 1, value, "",
      ]);
    }
  }
  return rows;
}

async function read(file) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size > 12_000_000)
    throw Error("Supply regular files up to 12 MB each.");
  return fs.readFile(file);
}
async function main([csv, pdf, output]) {
  if (!csv || !pdf || !output)
    throw Error("Specify the template CSV, local supplier PDF and new output CSV.");
  const bytes = await read(pdf);
  const rows = draft((await read(csv)).toString("utf8"), await extract(bytes));
  const result = "\ufeff" + Papa.unparse(rows, {
    quotes: true, escapeFormulae: /^[\s\u200b]*[=+@\-＝＋－＠]/u,
  });
  if (Buffer.byteLength(result) > 5_000_000)
    throw Error("Request smaller supplier lists.");
  await fs.writeFile(output, result, { flag: "wx", mode: 0o600 });
  return { count: rows.length - 1, hash: createHash("sha256").update(bytes).digest("hex") };
}
if (require.main === module)
  main(process.argv.slice(2)).then(({ count, hash }) => {
    console.log("Suggestions", count, "MRPs approved", 0);
    console.log("Source PDF SHA256", hash);
  }).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { draft, extract, main };
