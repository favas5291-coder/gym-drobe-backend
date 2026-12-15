"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { draft, extract, main } = require("../scripts/pdfMrp.cjs");
const feed = require("../utils/partner/mrpFeed");
const template = [
  "Product ID,Variant ID,SKU,Product,Colour,Size,Barcode,Currency,MRP",
  "p_1,v_101,TEE-XS,=1+1,Blue,XS,00012345600012,INR,",
  "p_1,v_102,TEE-S,Tee,Blue,S,036000291452,INR,",
].join("\n");
const title = "SKU         GTIN                MRP (INR)";
const first = "TEE-XS      00012345600012      1,199.50";
const second = "TEE-S       036000291452        899";

// Minimal synthetic text PDF, no extra runtime or test dependencies.
function pdf(lines) {
  const content = "BT /F1 10 Tf 50 740 Td 14 TL\n" +
    lines.map(line => "(" + line.replace(/[()]/g, "\\$&") + ") Tj T*\n").join("") + "ET\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] " +
      "/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
    "<< /Length " + content.length + " >>\nstream\n" + content + "endstream",
  ];
  let data = "%PDF-1.4\n", refs = "xref\n0 6\n0000000000 65535 f \n";
  for (const [i, obj] of objects.entries()) {
    refs += String(data.length).padStart(10, "0") + " 00000 n \n";
    data += (i + 1) + " 0 obj\n" + obj + "\nendobj\n";
  }
  return Buffer.from(data + refs + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
    data.length + "\n%%EOF\n");
}

test("Poppler reads a real text table locally but the resulting supplier feed approves nothing", async t => {
  if (spawnSync("pdftotext", ["-v"]).error?.code === "ENOENT")
    return t.skip("Optional Poppler pdftotext unavailable");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pdf-mrp-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "sheet.pdf");
  const out = path.join(dir, "suggestions.csv");
  const csv = path.join(dir, "request.csv");
  await fs.writeFile(csv, template);
  const run = () => main([csv, source, out]);
  await assert.rejects(extract(Buffer.from("%PDF-1.4\ninvalid")), /Cannot safely read/);
  await fs.writeFile(source, pdf([title, first, second.replace("TEE-S", "TEE-XS")]));
  await assert.rejects(run(), /ambiguous/);
  await assert.rejects(fs.stat(out), { code: "ENOENT" });
  await fs.writeFile(source, pdf([title, first, second]));
  const result = await run();
  assert.equal(result.count, 2);
  assert.match(result.hash, /^[a-f0-9]{64}$/);
  const rows = feed.decode(await fs.readFile(out), "text/csv");
  assert.deepEqual(rows.map(row => row["Suggested INR"]), ["1199.5", "899"]);
  assert.equal(rows[0].Barcode, "00012345600012");
  assert.equal(rows[0].Product, "'=1+1");
  assert.equal(rows[0].Option, "Blue / XS");
  for (const row of rows) {
    assert.equal(row.MRP, "");
    assert.equal(feed.normalize(row, "https://brand.example"), null);
    const filled = feed.normalize({ ...row, MRP: row["Suggested INR"] }, "https://brand.example");
    assert.equal(filled.mrp, Number(row["Suggested INR"]));
    assert.equal("v_" + filled.variant, row["Variant ID"]);
  }
  await assert.rejects(run(), /EEXIST/);
});

test("every page needs a matching explicit INR MRP declaration", async () => {
  const text = title + "\n" + first + "\f" + title + "\n" + second + "\f";
  assert.equal(draft(template, text)[2][6], 2);
  assert.equal(draft(template, "SKU   M.R.P. (INR)\nTEE-S   899")[1][1], "v_102");
  assert.equal(draft(template, "Barcode   Maximum Retail Price INR\n00012345600012   899")[1][1], "v_101");
  for (const heading of ["Price (INR)", "MRP", "MRP (USD)", "List price INR", "Discount INR"]) {
    assert.throws(() => draft(template, text.replace("MRP (INR)", heading)), /Expected/);
  }
  assert.throws(() => draft(template, text.replace(title + "\n" + second, second)), /Expected/);
  for (const invalid of ["USD 500", "0", "1.123", "599 (-10%)", "=1+1", "1,19.90"])
    assert.throws(() => draft(template, text.replace("899", invalid)), /Invalid INR/);
  assert.throws(() => draft(template, ""), /Expected/);
  await assert.rejects(extract(Buffer.from("wrong format")), /PDF price list/);
});

test("ambiguous, conflicting or unmatched variants reject the entire draft", () => {
  const text = title + "\n" + first;
  assert.throws(() => draft(template, text + "\n" + first.replace("1,199.50", "899")), /Repeated/);
  assert.throws(() => draft(template, text.replace("TEE-XS", "TEE-S")), /ambiguous/);
  assert.throws(() => draft(template, text.replace("000123", "123")), /ambiguous/);
  assert.throws(() => draft(template, text.replace("TEE-XS", "UNKNOWN")), /ambiguous/);
  assert.throws(() => draft(template.replace("TEE-S", "TEE-XS"), text), /ambiguous/);
  assert.throws(() => draft(template.replace("v_102", "v_101"), text), /Duplicate variant/);
  assert.throws(() => draft(template.replace("INR,", "USD,"), text), /ambiguous/);
  assert.throws(() => draft(template, text + "    499"), /columns/);
});
