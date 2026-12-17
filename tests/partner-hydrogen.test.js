const test = require("node:test");
const assert = require("node:assert/strict");
const { parse } = require("../utils/partner/hydrogen");
const { sitemap } = require("../utils/partner/discovery");
const { liveProduct } = require("../utils/partner/adapters");
const { normalized } = require("../utils/partner/product");
const source = {
  origin: "https://store.example",
  platform: "shopify",
  currency: "INR",
  priceMode: "smart99",
  repairEnabled: true,
};
const url = source.origin + "/products/test";
function render(change = () => {}) {
  const opts = ["S", "M", "L", "XL", "2XL"].map((name, i) => ({
    name,
    firstSelectableVariant: {
      id: "gid://shopify/ProductVariant/" + (i + 1),
      product: { handle: "test" },
      sku: "SKU-" + name,
      availableForSale: i !== 4,
      price: { currencyCode: "INR", amount: "1049.0" },
      selectedOptions: [{ name: "Size", value: name }],
    },
  }));
  const product = {
    id: "gid://shopify/Product/111",
    vendor: "Fitness",
    title: "Polo T-shirt",
    productType: "Polo",
    colorName: { value: "Stud Black" },
    handle: "test",
    availableForSale: true,
    images: { nodes: [{ url: source.origin + "/blue.jpg" }] },
    options: [{ name: "Size", optionValues: opts }],
    selectedOrFirstAvailableVariant: opts[0].firstSelectableVariant,
  };
  const ld = {
    "@type": "Product",
    url,
    sku: "SKU-S",
    name: product.title,
    brand: { name: product.vendor },
    offers: {
      "@type": "Offer",
      url,
      price: "1049",
      priceCurrency: "INR",
      availability: "https://schema.org/InStock",
    },
  };
  change(product, ld);
  const table = [];
  function store(v) {
    const i = table.push(null) - 1;
    table[i] = Array.isArray(v)
      ? v.map(store)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v).map(([k, x]) => ["_" + store(k), store(x)]),
          )
        : v;
    return i;
  }
  store({
    loaderData: {
      root: {},
      "routes/products.$handle": { product, recommendations: [{ id: 2 }] },
    },
  });
  return (
    '<link rel="canonical" href="' +
    url +
    '"><script type="application/ld+json">' +
    JSON.stringify(ld) +
    "</script><script>window.__reactRouterContext.streamController.enqueue(" +
    JSON.stringify(JSON.stringify(table)) +
    ")</script>"
  );
}
test("headless catalogue includes each confirmed variant with exact INR price, no invented MRP or stock count", async () => {
  const html = render();
  const row = parse(html, url, source);
  assert.deepEqual(
    row.variants.map((v) => v.availability),
    [true, true, true, true, false],
  );
  assert.ok(
    row.variants.every(
      (v) => v.stock == null && v.mrp == null && v.color === "Stud Black",
    ),
  );
  assert.ok(row.offerProof);
  assert.deepEqual(
    normalized(row, source, {}, { preview: true }).pricingDetails.map(
      (q) => q.sellingPaise,
    ),
    Array(5).fill(119900),
  );
  const calls = [];
  const read = async (_, address) => {
    calls.push(address);
    return { buffer: Buffer.from(address === url ? html : "") };
  };
  assert.equal(
    (await liveProduct(source, { source: row }, read)).variants.length,
    5,
  );
  assert.deepEqual(calls, [source.origin + "/robots.txt", url]);
});
test("no approval from recommendations, conditional offers, incomplete or inconsistent variants", () => {
  for (const change of [
    (p) => (p.isGiftCard = true),
    (p) => (p.handle = "other"),
    (p) => (p.requiresSellingPlan = true),
    (p) => p.options.push({ name: "Color" }),
    (p) => (p.options[0].optionValues[2].firstSelectableVariant = null),
    (p) => (p.options[0].optionValues[1].firstSelectableVariant.sku = "SKU-S"),
    (p, d) => (d.offers.price = "1"),
    (p, d) => (d.offers.priceCurrency = "USD"),
    (p, d) => (d.offers.requiresCoupon = true),
    (p, d) => (d.offers.availability = "https://schema.org/OutOfStock"),
  ])
    assert.throws(() => parse(render(change), url, source), /Cannot verify/);
  const row = parse(
    render(
      (p) =>
        (p.options[0].optionValues[2].firstSelectableVariant.price.amount =
          "1149"),
    ),
    url,
    source,
  );
  assert.equal(row.offerProof, undefined);
  assert.equal(row.variants[2].sourcePrice, "1149");
});
test("replay legacy all-404 cursor once, then skip unsupported Ajax URLs and report final failures", async () => {
  const seen = [];
  const read = async (_, u) => {
    seen.push(u);
    if (u.endsWith("/sitemap.xml"))
      return {
        buffer: Buffer.from(
          "<urlset><url><loc>" + url + "</loc></url></urlset>",
        ),
      };
    if (u === url) return { buffer: Buffer.from(render()) };
    if (u.endsWith("robots.txt")) return { buffer: Buffer.from("") };
    throw Object.assign(Error("missing"), { httpStatus: 404 });
  };
  const result = await sitemap(
    source,
    JSON.stringify({ skipped: 12, reasons: { http404: 12 }, found: 0 }),
    read,
  );
  assert.equal(result.rows.length, 1);
  assert.ok(!seen.includes(url + ".js"));
  await assert.rejects(
    sitemap(
      source,
      JSON.stringify({
        pageFormats: 2,
        found: 0,
        maps: [],
        pages: [url + "-missing"],
        seen: [],
        checked: 1,
        reasons: { http404: 1 },
        skipped: 1,
      }),
      read,
    ),
    (e) => e.discoverySummary?.discoverySkipped === 2,
  );
});
test("a confirmed fixed style retains its pack label without guessing variant combinations", () => {
  function pack(p) {
    const options = p.options[0].optionValues;
    for (const opt of options)
      opt.firstSelectableVariant.selectedOptions.push({
        name: "Style",
        value: "Pack of 3",
      });
    p.options.push({
      name: "Style",
      optionValues: [
        {
          name: "Pack of 3",
          firstSelectableVariant: options[0].firstSelectableVariant,
        },
      ],
    });
  }
  const row = parse(render(pack), url, source);
  assert.deepEqual(row.optionNames, ["size", "style"]);
  assert.equal(row.variants.length, 5);
  assert.equal(row.variants[4].color, "Pack of 3");
  assert.equal(row.variants[4].availability, false);
  for (const change of [
    (p) => p.options[1].optionValues.push({ name: "Pack of 2" }),
    (p) =>
      (p.options[0].optionValues[1].firstSelectableVariant.selectedOptions[1].value =
        "Pack of 4"),
    (p) => (p.options[1].optionValues[0].firstSelectableVariant = null),
  ])
    assert.throws(
      () =>
        parse(
          render((p) => {
            pack(p);
            change(p);
          }),
          url,
          source,
        ),
      /Cannot verify variant/,
    );
});

test("a private v2 scan can revisit missed option combinations once without repeating saved products", async () => {
  const { upgradeCursor } = require("../utils/partner/discovery");
  const known = source.origin + "/products/known";
  const sitemapUrl = source.origin + "/sitemap.xml";
  const state = {
    pageFormats: 2,
    hydrogen: true,
    seen: [sitemapUrl],
    maps: [],
    checked: 2,
    found: 1,
    skipped: 1,
    reasons: { variant: 1 },
  };
  const job = {
    cursor: JSON.stringify(state),
    discovered: 1,
    discoveryMethod: "sitemap",
  };
  const partner = { ...source, awaitingPublication: true };
  const cursor = await upgradeCursor(partner, job, async () => [known]);
  const batch = await sitemap(partner, cursor, async (_, address) => {
    if (address.endsWith("robots.txt")) return { buffer: Buffer.from("") };
    if (address === sitemapUrl)
      return {
        buffer: Buffer.from(
          "<urlset><url><loc>" +
            known +
            "</loc></url><url><loc>" +
            url +
            "</loc></url></urlset>",
        ),
      };
    assert.equal(address, url);
    return { buffer: Buffer.from(render()) };
  });
  assert.equal(batch.rows.length, 1);
  assert.equal(batch.total, 2);
  assert.equal(batch.skipped, 0);
  assert.equal(await upgradeCursor(source, job, assert.fail), job.cursor);
  const restricted = JSON.stringify({
    ...state,
    checked: 3,
    skipped: 2,
    reasons: { variant: 1, policy: 1 },
  });
  assert.equal(
    await upgradeCursor(partner, { ...job, cursor: restricted }, assert.fail),
    restricted,
  );
});
test("an explicit accessory size stays tied to its own variant and never supplies an MRP", () => {
  const page = (selectedName = "Accessory size") => render((p) => {
    const axis = p.options[0];
    axis.name = "Accessory size";
    axis.optionValues.length = 1;
    const opt = axis.optionValues[0];
    opt.name = "One size";
    opt.firstSelectableVariant.selectedOptions = [{ name: selectedName, value: opt.name }];
  });
  const row = parse(page(), url, source);
  assert.deepEqual(row.optionNames, ["accessory size", "color"]);
  assert.equal(row.labels.size, "Size");
  assert.equal(row.variants.length, 1);
  const variant = row.variants[0];
  assert.equal(variant.size, "One size");
  assert.equal(variant.availability, true);
  assert.equal(variant.sku, "SKU-S");
  assert.ok(variant.mrp == null);
  assert.throws(() => parse(page("Size"), url, source), /variant/);
  assert.throws(() => parse(page(), url, { ...source, repairEnabled: false }), /axis/);
});

test("capacity labels keep the original decimal and stock selection", () => {
  const row = parse(
    render((p) => {
      const axis = p.options[0];
      axis.name = "Capacity";
      axis.optionValues.forEach((o, i) => {
        o.name = i + 1 + ".2 L";
        o.firstSelectableVariant.selectedOptions = [
          { name: "Capacity", value: o.name },
        ];
      });
    }),
    url,
    source,
  );
  assert.deepEqual(row.optionNames, ["capacity", "color"]);
  assert.equal(row.variants[0].size, "1․2 L");
  assert.equal(row.variants[4].availability, false);
});

test("headless MRP evidence stays with its SKU, while a product declaration covers the product", () => {
  const { resolve } = require("../utils/partner/mrp");
  const resolvePage = (fn) =>
    resolve(parse(render(fn), url, source), source).variants.map((v) => v.mrp);
  assert.deepEqual(
    resolvePage((p, d) => {
      d.offers.maximumRetailPrice = { amount: "1299", currencyCode: "INR" };
      p.options[0].optionValues[1].firstSelectableVariant.metafields = {
        nodes: [{ key: "manufacturer_mrp", value: "1399" }],
      };
      p.options[0].optionValues[2].firstSelectableVariant.compareAtPrice = {
        amount: "1599",
        currencyCode: "INR",
      };
    }),
    [1299, 1399, undefined, undefined, undefined],
  );
  assert.deepEqual(
    resolvePage((p) => (p.maximum_retail_price = "₹1,899")),
    Array(5).fill(1899),
  );
  assert.throws(
    () => resolvePage((p) => (p.mrp = { amount: "100", currencyCode: "USD" })),
    /Cannot verify/,
  );
});

test("a headless sitemap checkpoints at ten fresh items and resumes without duplicates", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
  const partner = { ...source, origin: "https://many.example" };
  const pages = Array.from({ length: 12 }, (_, i) => partner.origin + "/products/top" + i);
  const cursor = JSON.stringify({
    pageFormats: 3, hydrogen: true, maps: [], seen: [], checked: 0, pages, found: 0,
  });
  const read = async (_, address) => {
    if (address.endsWith("/robots.txt")) return { buffer: Buffer.from("") };
    t.mock.timers.tick(1000);
    const i = pages.indexOf(address);
    assert.ok(i >= 0);
    const html = render((product, schema) => {
      schema.url = schema.offers.url = address;
      product.id = "gid://shopify/Product/" + (i + 1);
      product.handle = "top" + i;
      for (const option of product.options[0].optionValues)
        option.firstSelectableVariant.product.handle = product.handle;
    }).replace('href="' + url + '"', 'href="' + address + '"');
    return { buffer: Buffer.from(html) };
  };
  const first = await sitemap(partner, cursor, read);
  assert.equal(first.rows.length, 10);
  assert.equal(first.total, 12);
  const last = await sitemap(partner, first.next, read);
  assert.equal(last.next, null);
  assert.deepEqual([...first.rows, ...last.rows].map(r => r.url), pages);
});

function approvedShop(host) {
  const origin = "https://" + host + ".example";
  return {
    ...source, _id: "shop", origin, supplier: "supplier",
    autoPublish: true, releaseWhenReady: true, dispatchConfirmed: true,
    syncStock: true, syncPrice: true,
    cataloguePermission: { approvedAt: new Date(), supplier: "supplier", origin, showPending: true },
  };
}
const linkedQuery = rows => ({
  select() { return this; }, limit() { return this; }, maxTimeMS() { return this; },
  lean: () => rows,
});

test("an approved inventory pass prioritizes older linked pages, then checks a separate, bounded list of stale previews", async t => {
  const { plan } = require("../utils/partner/linkedPages");
  const { Listing } = require("../models/PartnerImport");
  const shop = approvedShop("ordered");
  const link = handle => shop.origin + "/products/" + handle;
  const row = (handle, age = 20) => ({
    canonical: link(handle), lastVerified: new Date(Date.now() - age * 60000),
    publicationState: "blocked",
  });
  const query = t.mock.method(Listing, "find", filter => {
    assert.equal(filter.connection, shop._id);
    assert.equal(filter["source.hydrogen"], true);
    assert.equal(filter.discontinued.$ne, true);
    assert.equal(filter.publicationHold.$ne, true);
    return linkedQuery([
      row("polo", 26), row("cap", 30), row("fresh", 2),
      { ...row("blocked", 45), linkedPageRetryAt: new Date(Date.now() + 86400000) },
      { ...row("other", 60), canonical: "https://private.example/products/other" },
      { ...row("sellable", 2), publicationState: "published" },
      { ...row("not-listed", 80), publicationState: "published" },
      row("test?query=unsafe", 60), row("../admin", 40),
      row("a"), row("b"), row("c"), row("d"),
    ]);
  });
  const pages = ["new", "polo", "second", "cap", "sellable"].map(link);
  const state = { pages };
  for (const job of [
    undefined, { mode: "prepare" }, { mode: "import" }, { mode: "sync", existingOnly: true },
  ]) await plan(shop, job, state);
  for (const patch of [
    { autoPublish: false }, { paused: true }, { credential: "private" }, { cataloguePermission: {} },
  ]) await plan({ ...shop, ...patch }, { mode: "sync" }, state);
  assert.equal(query.mock.callCount(), 0);
  assert.deepEqual(state, { pages });
  await plan(shop, { mode: "sync" }, state);
  assert.deepEqual(state.pages, ["sellable", "cap", "polo", "new", "second"].map(link));
  assert.deepEqual(state.rechecks, ["a", "b", "c"].map(link));
  const partial = { pages, skipped: 1 };
  await plan(shop, { mode: "sync" }, partial);
  assert.equal(partial.rechecks, undefined);
});

test("an omitted preview needs fresh canonical Hydrogen evidence and every matching variant, never estimated MRP", async t => {
  const { Listing } = require("../models/PartnerImport");
  const { matches } = require("../utils/partner/linkedPages");
  const shop = approvedShop("omitted");
  const job = { mode: "sync" };
  const canonical = shop.origin + "/products/test";
  const html = render().replaceAll(source.origin, shop.origin);
  const old = parse(html, canonical, shop);
  const listing = { _id: "row", externalId: String(old.id), canonical, source: old,
    publicationState: "blocked", lastVerified: new Date(Date.now() - 3600000) };
  t.mock.method(Listing, "findOne", query => {
    assert.equal(query["source.url"], canonical);
    assert.equal(query.publicationState, "blocked");
    assert.ok(query.lastVerified.$lte < new Date());
    return linkedQuery(listing);
  });
  const calls = [];
  const reader = async (_, address) => {
    calls.push(address);
    return { buffer: Buffer.from(address === canonical ? html : ""), url: address };
  };
  const cursor = JSON.stringify({
    maps: [], pages: [], rechecks: [canonical], hydrogen: true, checked: 5, found: 5,
  });
  const result = await require("../utils/partner/adapters").page(shop, cursor, reader, null, job);
  assert.equal(result.next, null);
  assert.equal(result.total, 6);
  assert.equal(result.rechecking, true);
  assert.deepEqual(calls, [shop.origin + "/robots.txt", canonical]);
  const [raw] = result.rows;
  assert.ok(raw.offerProof);
  assert.equal(raw.pageMrp.outcome, "missing");
  assert.ok(matches(listing, raw));
  for (const patch of [
    { discontinued: true }, { publicationRestricted: true }, { id: 112 }, { brand: "different" },
    { url: canonical + "-next" }, { variants: raw.variants.slice(1) }, { offerProof: undefined },
    { fulfillmentReady: false }, { hydrogen: false },
    ...["sku", "id", "color", "size"].map(field => ({
      variants: raw.variants.map((v, i) => i === 2 ? { ...v, [field]: "changed" } : v),
    })),
  ]) assert.equal(matches(listing, { ...raw, ...patch }), false);
  assert.equal(matches({ ...listing, discontinued: true }, raw), false);
  assert.equal(matches({ ...listing, publicationState: "protected" }, raw), false);
});

test("a vanished or robots-denied linked page cannot refresh stock and repeated requests are suppressed", async t => {
  const { Listing } = require("../models/PartnerImport");
  const { recheck } = require("../utils/partner/linkedPages");
  const writes = [];
  t.mock.method(Listing, "findOne", query => linkedQuery({
    _id: "row", canonical: query.canonical, lastVerified: new Date(Date.now() - 3600000),
  }));
  t.mock.method(Listing, "updateOne", (filter, change, options) => writes.push({ filter, change, options }));
  const calls = [];
  for (const denied of [false, true]) {
    const shop = approvedShop(denied ? "denied" : "gone");
    const reader = async (_, address) => {
      if (address.endsWith("/robots.txt")) return {
        buffer: Buffer.from(denied ? "User-agent: *\nDisallow: /products/" : ""),
      };
      calls.push(address);
      throw Object.assign(Error("Missing product"), { httpStatus: 404 });
    };
    await assert.rejects(recheck(shop, { mode: "sync" }, shop.origin + "/products/test", reader),
      error => denied ? error.code === "ROBOTS_DENIED" : error.httpStatus === 404);
    const { filter, change, options } = writes.at(-1);
    assert.equal(filter._id, "row");
    assert.equal(filter.canonical, shop.origin + "/products/test");
    assert.deepEqual(Object.keys(change.$set), ["linkedPageRetryAt"]);
    assert.ok(change.$set.linkedPageRetryAt > Date.now() + 3600000);
    assert.equal(options.timestamps, false);
  }
  assert.equal(writes.length, 2);
  assert.deepEqual(calls, ["https://gone.example/products/test"]);
});

test("a Hydrogen product group verifies only exact complete offers and is checked again before payment", async () => {
  const { resolve } = require("../utils/partner/mrp");
  const shop = approvedShop("group");
  const canonical = shop.origin + "/products/test";
  const html = render().replaceAll(source.origin, shop.origin);
  const row = parse(html, canonical, shop);
  const group = {
    "@type": "ProductGroup", productGroupID: String(row.id), url: canonical,
    description: "MRP for all variants: ₹1,599",
    hasVariant: row.variants.map(v => ({
      "@type": "Product", sku: v.sku, size: v.size, color: v.color,
      url: canonical + "?variant=" + v.id,
      offers: { "@type": "Offer", price: v.sourcePrice, priceCurrency: "INR" },
    })),
  };
  const read = patch => parse(html + '<script type="application/ld+json">' +
    JSON.stringify({ ...group, ...patch }) + "</script>", canonical, shop);
  const confirmed = read();
  const prices = item => resolve(item, shop).variants.map(v => v.mrp);
  assert.deepEqual(prices(confirmed), Array(5).fill(1599));
  for (const patch of [
    { productGroupID: "other" }, { description: "MRP for all sizes: ₹1599" },
    { hasVariant: group.hasVariant.slice(1) }, { description: "₹1599" },
  ]) assert.deepEqual(prices(read(patch)), Array(5).fill(undefined));
  const refreshed = await liveProduct(shop, { source: confirmed }, async (_, address) =>
    ({ buffer: Buffer.from(address === canonical ? html : "") }));
  assert.deepEqual(prices(refreshed), Array(5).fill(undefined));
});

test("Bottom Size preserves every source variant without admitting a bundle or inferring an MRP", () => {
  const page = (name = "Bottom Size", selected = name) => render((p) => {
    const axis = p.options[0];
    axis.name = name;
    for (const o of axis.optionValues) o.firstSelectableVariant.selectedOptions[0].name = selected;
  });
  const row = parse(page(), url, source);
  assert.deepEqual(row.optionNames, ["bottom size", "color"]);
  assert.equal(row.labels.size, "Size");
  assert.deepEqual(row.variants.map(v => [v.size, v.sku, v.availability]),
    ["S", "M", "L", "XL", "2XL"].map(s => [s, "SKU-" + s, s !== "2XL"]));
  assert.ok(row.variants.every(v => v.mrp == null));
  assert.throws(() => parse(page("Bottom Size", "Size"), url, source), /variant/);
  assert.throws(() => parse(page("T-shirt (Size)"), url, source), /axis/);
  assert.throws(() => parse(page(), url, { ...source, repairEnabled: false }), /axis/);
});
