const test = require("node:test");
const assert = require("node:assert/strict");
const { settings, normalize } = require("../utils/reviewImports");
const photo = require("../utils/reviewPhoto");
const { publicReview } = require("../utils/productReviews");
const rule = { origin: "https://example.org", connection: "e".repeat(24),
  supplier: "d".repeat(24), rights: "reviews", feed: "https://example.org/export",
  until: "2100-01-01", evidence: "contract", source: "Official brand" };
const item = { id: "a", rating: 1, published: true, comment: "Very poor quality",
  email: "private@example.org", publicAlias: "Jo", date: "2025-01-01T00:00:00Z",
  media: [{ kind: "photo", url: "https://example.org/a.jpg", approved: true },
    { kind: "photo", url: "https://unknown.org/a.jpg", approved: true }] };
const group = { externalId: "A", reviews: [item, { ...item, published: false }] };
const feed = { origin: rule.origin, complete: true, products: [group] };
test("review rights require active scoped evidence and a secure connection", () => {
  assert.equal(settings(JSON.stringify([rule])).length, 1);
  for (const change of [{until:"1999-01-01"}, {feed:"http://example.org"}, {supplier:null},
    {feed:"https://127.0.0.1/export"}, {evidence:""}, {rights:"paid"}]) {
    assert.equal(settings(JSON.stringify([{...rule,...change}])).length, 0);
  }
  assert.equal(settings(JSON.stringify([rule,rule])).length, 0);
});
test("negative reviews remain, personal metadata and unlicensed media stay private", () => {
  const [result] = Object.values(normalize(feed, rule));
  assert.equal(result.rating, 1);
  assert.equal(result.count, 1);
  assert.equal(result.rows[0].comment, item.comment);
  assert.equal(result.rows[0].name, "");
  assert.equal(result.rows[0].email, undefined);
  assert.deepEqual(result.rows[0].media, []);
  const [licensed] = Object.values(normalize(feed, { ...rule, allowAliases:true,
    allowMedia:true, mediaOrigin: rule.origin }));
  assert.equal(licensed.rows[0].name, "Jo");
  assert.equal(licensed.rows[0].media.length, 1);
});
test("missing pages, mismatches, duplicates and aggregate-only grants cannot import full reviews", () => {
  assert.throws(() => normalize({ ...feed, complete:false }, rule));
  assert.throws(() => normalize({ ...feed, origin:"https://other.site" }, rule));
  assert.throws(() => normalize({ ...feed, products:[{ ...group, reviews:[item,item] }] }, rule));
  const [summary] = Object.values(normalize({ ...feed, products:[{ ...group, count:8, rating:4.1 }] },
    { ...rule, rights:"aggregate" }));
  assert.deepEqual(summary, { count:8, rating:4.1 });
});
test("native review output omits account, voters, reporters, private image bytes and surname", () => {
  const view = publicReview({ _id:1, user:"private", name:"Jo Smith", helpful:["voter"],
    reports:["name"], photo:"sensitive" });
  assert.equal(view.name,"Jo");
  assert.equal(view.helpful,1);
  assert.equal(view.userId,undefined);
  assert.equal(view.reports,undefined);
  assert.equal(view.photo,undefined);
});
test("review photo rejects remote or active input and strips metadata from uploads", async () => {
  const sharp = require("sharp");
  await assert.rejects(photo("https://example.org/pic.jpg"));
  await assert.rejects(photo("data:image/jpeg;base64," + Buffer.from("<svg></svg>").toString("base64")));
  const image = await sharp({ create:{ width:12,height:15,channels:3,background:"red" } })
    .jpeg().withMetadata().toBuffer();
  const meta = await sharp(await photo("data:image/jpeg;base64," + image.toString("base64"))).metadata();
  assert.equal(meta.format,"webp");
  assert.equal(meta.exif,undefined);
});
