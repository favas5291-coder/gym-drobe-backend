"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawnSync } = require("node:child_process");
const run = require("node:util").promisify(execFile);
const Papa = require("papaparse");

test("package CLI extracts a labelled INR price with real Tesseract and keeps MRP blank for approval", async (t) => {
  const languages = spawnSync("tesseract", ["--list-langs"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (
    languages.error?.code === "ENOENT" ||
    (languages.status === 0 && !/^eng\s*$/m.test(languages.stdout))
  ) {
    return t.skip("Optional Tesseract English language data unavailable");
  }
  assert.equal(languages.status, 0);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "partner-ocr-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const template = path.join(root, "template.csv");
  const output = path.join(root, "review.csv");
  await fs.writeFile(
    template,
    "Product ID,Variant ID,SKU,Product,Option,MRP\np_21,v_101,BLACK-XS,Tee,XS,\n",
  );
  // No network, partner documents, real products or supplier information.
  const fixture = Buffer.from(`<svg width="1100" height="300">
    <rect width="1100" height="300" fill="white"/>
    <g fill="black" font-size="64" font-family="DejaVu Sans, sans-serif">
      <text x="80" y="110">SKU: BLACK-XS</text>
      <text x="80" y="214">MRP: INR 899</text>
    </g>
  </svg>`);
  const cache = process.env.XDG_CACHE_HOME;
  try {
    process.env.XDG_CACHE_HOME = root;
    await require("sharp")(fixture).png().toFile(path.join(root, "label.png"));
  } finally {
    if (cache == null) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = cache;
  }
  await fs.writeFile(path.join(root, "unreadable.png"), "invalid image");
  await run(
    process.execPath,
    [path.join(__dirname, "../scripts/packageMrp.cjs"), template, root, output],
    { timeout: 38000 },
  );
  const rows = Papa.parse(await fs.readFile(output, "utf8"), { header: true });
  assert.deepEqual(rows.errors, []);
  assert.equal(rows.data.length, 2);
  const match = rows.data.find((r) => r["Package photo"] === "label.png");
  assert.equal(match["Product ID"], "p_21");
  assert.equal(match["Variant ID"], "v_101");
  assert.equal(match["Suggested INR"], "899");
  assert.ok(rows.data.every((r) => r.MRP === ""));
  assert.equal(
    rows.data.find((r) => r["Package photo"] === "unreadable.png")[
      "Suggested INR"
    ],
    "",
  );
});
