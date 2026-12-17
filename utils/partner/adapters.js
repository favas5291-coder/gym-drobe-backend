"use strict";
const { selections, optionNames } = require("./selection");
const { SaxesParser } = require("saxes");
const { parse } = require("papaparse");
const { secureUrl, read } = require("./access");
const gaps = require("./catalogueGaps");
const { facts, axes:variantAxes } = require("./productFacts");
const { metadata, applyAjaxComparison } = require("./mrp");
const { restrictedPrice } = require("./pricing");
const priceFlags = (row) => restrictedPrice(row) ? { conditionalPrice: true } : {};
const JSON_TYPES = ["application/json", "application/feed+json"];
const XML_TYPES = [
  "application/xml",
  "text/xml",
  "application/rss+xml",
  "application/atom+xml",
];
const HTML_TYPES = ["text/html", "application/xhtml+xml"];

function xmlTree(text) {
  const parser = new SaxesParser(),
    root = { children: [] },
    stack = [root];
  let count = 0;
  parser.on("doctype", () => {
    throw Error("External declarations are not accepted.");
  });
  parser.on("opentag", (tag) => {
    if (++count > 100000 || stack.length > 32)
      throw Error("XML page exceeds limits.");
    const node = {
      name: tag.name.split(":").pop(),
      text: "",
      children: [],
      attributes: tag.attributes,
    };
    stack.at(-1).children.push(node);
    stack.push(node);
  });
  parser.on("text", (value) => {
    stack.at(-1).text += value;
  });
  parser.on("cdata", (value) => {
    stack.at(-1).text += value;
  });
  parser.on("closetag", () => stack.pop());
  parser.write(text).close();
  return root.children[0];
}
function typedFeedFields(row) {
  const value = { ...row, ...facts(row) };
  if (
    row.regular_price ||
    row.compare_at_price ||
    (row.sale_price && row.price)
  )
    value.regularPrice ??=
      row.regular_price || row.compare_at_price || row.price;
  if(row.sale_price || row.selling_price || row.price || row.retail_price)
    value.sourcePrice ??= row.sale_price || row.selling_price || row.price || row.retail_price;
  if(row.original_price)value.regularPrice ??= row.original_price;
  if (row.sale_price_effective_date)
    [value.saleStart, value.saleEnd] = row.sale_price_effective_date.split("/");
  for (const key of ["fulfillmentReady", "discontinued", "availability"]) {
    if (row[key] === "true" || row[key] === "false")
      value[key] = row[key] === "true";
  }
  return value;
}
function decodeRows(buffer, type, source, address) {
  const text = buffer.toString("utf8");
  if (JSON_TYPES.includes(type)) {
    const body = JSON.parse(text);
    if (source && address && require("./bigCommerce").supports(body, address))
      return require("./bigCommerce").decode(body, source, address);
    if (!Array.isArray(body.products))
      throw Error("Feed needs a products array.");
    return {
      rows: body.products.map(p=> {
        if(!p || typeof p!=="object")return p;
        const row=typedFeedFields(p);
        if(Array.isArray(row.variants))row.variants=row.variants.map(v=>v&&typeof v==="object"?typedFeedFields(v):v);
        return row;
      }),
      next: body.next || null,
      ...(Number.isSafeInteger(body.total) && body.total >= 0
        ? { total: body.total }
        : {}),
    };
  }
  if (["text/csv", "application/csv"].includes(type)) {
    const parsed = parse(text, {
      delimiter: ",",
      header: false,
      skipEmptyLines: "greedy",
    });
    if (parsed.errors.length)
      throw Error("Invalid CSV. Check quotes and delimiters.");
    const [headers, ...records] = parsed.data;
    if (
      !headers?.length ||
      headers.length > 200 ||
      headers.some(
        (key) =>
          !/^[A-Za-z][A-Za-z0-9_]{0,80}$/.test(key) ||
          ["constructor", "prototype"].includes(key),
      ) ||
      new Set(headers).size !== headers.length
    )
      throw Error("Invalid or duplicate CSV fields.");
    const rows = records.map((values) => {
      if (values.length !== headers.length)
        throw Error("CSV field count does not match the header.");
      return Object.fromEntries(
        headers.map((key, index) => [key, values[index]]),
      );
    });
    return {
      rows: rows.map((r) => ({
        ...typedFeedFields(r),
        variants: r.variants ? JSON.parse(r.variants).map(typedFeedFields) : undefined,
        images: r.images ? JSON.parse(r.images) : undefined,
        colorImages: r.colorImages ? JSON.parse(r.colorImages) : undefined,
      })),
      next: null,
    };
  }
  const tree = xmlTree(text);
  const parent =
    tree.name === "rss"
      ? tree.children.find((c) => c.name === "channel")
      : tree;
  if (!parent || !["channel", "products", "feed"].includes(parent.name))
    throw Error("Unrecognized XML feed.");
  const rows = parent.children
    .filter((n) => ["product", "item", "entry"].includes(n.name))
    .map((n) => {
      const obj = Object.fromEntries(
        n.children.map((c) => [c.name, c.text.trim()]),
      );
      const price = String(obj.sale_price || obj.price || "").match(
        /^(\d+(?:\.\d{1,2})?)(?:\s+([A-Z]{3}))?$/,
      );
      return {
        ...typedFeedFields(obj),
        name: obj.title || obj.name,
        url: obj.link || obj.url,
        sourcePrice: price?.[1] ?? obj.sourcePrice ?? obj.selling_price ?? obj.retail_price,
        regularPrice: obj.regularPrice || obj.price?.replace(/\s+INR$/, ""),
        currency: price?.[2] || obj.currency,
        images: n.children
          .filter((c) =>
            ["image", "image_link", "additional_image_link"].includes(c.name),
          )
          .map((c) => c.text.trim()),
        variants: obj.variants ? JSON.parse(obj.variants).map(typedFeedFields) : undefined,
        colorImages: obj.colorImages ? JSON.parse(obj.colorImages) : undefined,
      };
    });
  return {
    rows,
    next: parent.children.find((n) => n.name === "next")?.text.trim() || null,
  };
}
function shopify(p, source) {
  const cleanLabel = (value) =>
    typeof value === "string"
      ? value.replace(/<[^>]*>|[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120)
      : "";
  const names = (p.options || []).map((o) =>
    cleanLabel(o.name).toLowerCase(),
  );
  const gender = cleanLabel(p.gender ?? p.target_gender);
  const collections = [p.collections].flat().slice(0, 100)
    .map((c) => cleanLabel(c?.title ?? c)).filter(Boolean);
  const launchedAt = cleanLabel(p.published_at);
  const option = (v, regex) => {
    const i = names.findIndex((n) => regex.test(n));
    return i < 0 ? "" : v["option" + (i + 1)] || "";
  };
  const choices = source.repairEnabled ? p.variants?.map(v => selections(names.map((name,i) => ({
    name,value:v["option"+(i+1)],
  })))) : null;
  return {
    id: p.id,
    ...facts(p),
    ...priceFlags(p),
    name: p.title,
    ...(gender ? {gender} : {}),
    ...(collections.length ? {collections} : {}),
    ...(names.length ? {optionNames: names} : {}),
    ...(choices?.length ? {labels:choices[0].labels} : {}),
    ...(choices?.some(choice=>choice.invalid) ? {unsupported:true} : {}),
    ...(launchedAt && Number.isFinite(Date.parse(launchedAt)) ? {launchedAt} : {}),
    description: p.body_html,
    colorImages: require("./media").galleries(
      p.variants?.map((v,i) => ({
        id: v.id,
        color: choices ? choices[i].color : option(v, /^colou?r$/),
        featured_image: v.featured_image,
        image_id: v.image_id,
      })),
      p.images,
      p.id,
    ),
    brand: p.vendor,
    category: p.product_type,
    mrp: p.mrp,
    ...metadata(p),
    tags: p.tags,
    inventoryUrl: "/products/" + encodeURIComponent(p.handle) + ".json",
    fulfillmentReady: source.dispatchConfirmed === true,
    url: new URL("/products/" + encodeURIComponent(p.handle), source.origin)
      .href,
    images: p.images?.map((i) => i.src),
    currency: source.currency,
    variants: p.variants?.map((v,i) => ({
      id: v.id,
      sku: v.sku,
      ...facts(v),
      ...variantAxes(names.map((name,j) => ({name,value:v["option"+(j+1)]}))),
      ...(source.privateDraft && Number.isSafeInteger(v.id) && v.id > 0 &&
        typeof p.handle === "string" && /^[a-z0-9_-]+$/i.test(p.handle)
        ? {url: new URL("/products/" + p.handle + "?variant=" + v.id, source.origin).href} : {}),
      ...(v.price_currency ? {currency:v.price_currency} : {}),
      size: choices ? choices[i].size : option(v, /^size$/),
      color: choices ? choices[i].color : String(option(v, /^colou?r$/)).trim().replace(/\s+/g, " "),
      mrp: v.mrp,
      ...metadata(v),barcode:v.barcode,compareAtPrice:v.compare_at_price,
      ...priceFlags(v),
      sourcePrice: v.price,
      regularPrice: v.regular_price ?? v.compare_at_price,
      stock: v.inventory_quantity,
      availability: p.available === false ? false : v.available,
      ...require("./deferredStock").guard(v,p),
    })),
  };
}
function wooAvailability(status) {
  if (status === "outofstock") return false;
  if (status === "instock") return true;
  return undefined;
}
function woo(p, source) {
  return {
    id: p.id,
    name: p.name,
    ...metadata(p),...(p.global_unique_id?{barcode:p.global_unique_id}:{}),
    url: p.permalink,
    description: p.description,
    category: p.categories?.[0]?.name,
    brand: p.brands?.[0]?.name,
    images: p.images?.map((i) => i.src),
    ...priceFlags(p),
    sourcePrice: p.price,
    regularPrice: p.regular_price,
    ...(p.on_sale
      ? {
          saleStart: p.date_on_sale_from_gmt && p.date_on_sale_from_gmt + "Z",
          saleEnd: p.date_on_sale_to_gmt && p.date_on_sale_to_gmt + "Z",
        }
      : {}),
    currency: source.currency,
    sku: p.sku,
    stock: p.stock_quantity,
    availability: wooAvailability(p.stock_status),
    ...require("./deferredStock").guard(p),
    unsupported: !["simple", "variable"].includes(p.type),
    inventoryUrl: "/wp-json/wc/v3/products/" + encodeURIComponent(p.id),
    fulfillmentReady:
      source.dispatchConfirmed === true && p.status === "publish",
  };
}
function magento(p, source) {
  const attrs = Object.fromEntries(
    (p.custom_attributes || []).map((a) => [a.attribute_code, a.value]),
  );
  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    ...metadata(p),...(p.global_unique_id?{barcode:p.global_unique_id}:{}),
    description: attrs.description,
    category: attrs.category,
    brand: attrs.brand,
    currency: source.currency,
    ...priceFlags(p),
    sourcePrice: p.final_price ?? p.price,
    regularPrice: p.regular_price ?? p.price,
    stock: p.extension_attributes?.stock_item?.qty,
    availability:
      p.status === 2 ||
      [false, 0, "0"].includes(p.extension_attributes?.stock_item?.is_in_stock)
        ? false
        : [true, 1, "1"].includes(
              p.extension_attributes?.stock_item?.is_in_stock,
            )
          ? true
          : undefined,
    url:
      attrs.url_key &&
      new URL("/" + attrs.url_key + ".html", source.origin).href,
    images: p.media_gallery_entries
      ?.filter((i) => !i.disabled)
      .map(
        (i) =>
          new URL(
            "/media/catalog/product/" + i.file.replace(/^\/+/, ""),
            source.origin,
          ).href,
      ),
    inventoryUrl: "/rest/V1/products/" + encodeURIComponent(p.sku),
    fulfillmentReady: source.dispatchConfirmed === true && p.status === 1,
    unsupported: p.type_id !== "simple" || attrs.special_price != null,
  };
}

async function wooDetails(p, source, reader) {
  const product = woo(p, source);
  if (p.type !== "variable") return product;
  const variants = [];
  const declared = source.repairEnabled && Array.isArray(p.attributes)
    ? p.attributes.filter(a => a?.variation === true).sort((a,b) => (a.position ?? 0) - (b.position ?? 0))
    : [];
  let axes = declared.length ? optionNames(declared).map(a => a.name) : null;
  for (let pageNumber = 1; pageNumber <= 50; pageNumber++) {
    const endpoint =
      product.inventoryUrl + "/variations?per_page=50&page=" + pageNumber;
    const res = await reader(source, endpoint, JSON_TYPES);
    const batch = JSON.parse(res.buffer.toString());
    if (!Array.isArray(batch))
      throw Error("Partner variant page was unavailable.");
    for (const v of batch) {
      const pick = (regex) =>
        v.attributes?.find((a) => regex.test(a.name))?.option;
      let selected;
      if (source.repairEnabled) {
        const attrs = optionNames(v.attributes);
        // Some partners omit the parent's attribute list. Use a stable
        // order across variant pages, imports, and checkout even then.
        axes ??= attrs.map(a => a.name).sort();
        selected = selections(attrs, axes);
        if (!axes.length || selected.invalid) product.unsupported = true;
        product.labels = selected.labels;
        product.optionNames = axes;
      } else if (v.attributes?.some((a) => !/^size$|^colou?r$/i.test(a.name)))
        product.unsupported = true;
      variants.push({
        id: v.id,
        sku: v.sku,
        ...variantAxes(optionNames(v.attributes)),
        ...(v.description ? { description: v.description } : {}),
        ...metadata(v),...(v.global_unique_id?{barcode:v.global_unique_id}:{}),
        size: source.repairEnabled ? selected.size : pick(/^size$/i),
        color: source.repairEnabled ? selected.color : pick(/^colou?r$/i),
        ...(v.image?.src ? { image: v.image.src } : {}),
        ...priceFlags(v),
        sourcePrice: v.price,
        regularPrice: v.regular_price ?? v.compare_at_price,
        ...(v.on_sale
          ? {
              saleStart:
                v.date_on_sale_from_gmt && v.date_on_sale_from_gmt + "Z",
              saleEnd: v.date_on_sale_to_gmt && v.date_on_sale_to_gmt + "Z",
            }
          : {}),
        stock: v.stock_quantity,
        availability:
          v.status && v.status !== "publish"
            ? false
            : wooAvailability(v.stock_status),
        ...require("./deferredStock").guard(v),
      });
    }
    if (batch.length < 50) {
      product.variants = variants;
      product.colorImages = require("./media").galleries(variants);
      return product;
    }
  }
  throw Error("Partner variation list exceeds the 2,500-option product limit.");
}
async function liveProduct(source, listing, reader = read, discovery = false) {
  if (source.platform === "shopify-admin")
    return require("./shopifyAdmin").live(source, listing.externalId, reader);
  if (source.platform === "feed" && listing.source.bigCommerce === true) {
    if (!listing.source.inventoryUrl)
      throw Error("Connect a BigCommerce live product endpoint.");
    const url = secureUrl(listing.source.inventoryUrl, source.origin);
    const res = await reader(source, url, JSON_TYPES);
    return require("./bigCommerce").live(
      JSON.parse(res.buffer.toString()), listing, source,
    );
  }
  if(source.platform==="shopify" && listing.source.offerPage)
    return require("./shopifyPage").readPage(source,listing.source.url,reader);
  const request = listing.source.sitemapProduct && source.platform === "shopify"
    ? (s,url,types) => require("./crawl").fetchPage(s,url,types,reader) : reader;
  const res = await request(source, listing.source.inventoryUrl, JSON_TYPES);
  const data = JSON.parse(res.buffer.toString());
  if (source.platform === "woocommerce")
    return wooDetails(data, source, reader);
  if (source.platform === "magento") return magento(data, source);
  if (source.platform === "shopify" && (discovery || !source.inventoryTemplate)) {
    if (discovery && (!Array.isArray(data?.product?.variants) || !data.product.variants.length ||
        !Array.isArray(data.product.options) || !Array.isArray(data.product.images)))
      throw Error("Cannot verify this product.");
    if (source.privateDraft && !source.currency && discovery &&
        data.product?.variants.every(v => v?.price_currency === "INR")) source = {...source,currency:"INR"};
    const product = shopify(data.product || data, source);
    // Shopify's product JSON carries currency, while Ajax carries availability in the storefront market.
    if (
      discovery || source.repairEnabled &&
      source.statusSales &&
      product.variants?.some((v) => v.stock == null)
    ) {
      const path = listing.source.inventoryUrl.replace(/\.json$/, ".js");
      const ajax = JSON.parse(
        (
          await request(source, path, [
            ...JSON_TYPES,
            "text/javascript",
            "application/javascript",
          ])
        ).buffer.toString(),
      );
      if (!Array.isArray(ajax?.variants) || ajax.id !== product.id || ajax.requires_selling_plan ||
          restrictedPrice(ajax) || ajax.quantity_rule?.max === 0)
        throw Error("Cannot verify this product.");
      const byId = new Map(ajax.variants.map((v) => [v.id, v]));
      if (byId.size !== ajax.variants.length)
        throw Error("Conflicting variant identities.");
      if (new Set(product.variants.map(v=>v.id)).size !== product.variants.length ||
          (discovery && byId.size !== product.variants.length) ||
          ((discovery || ajax.handle != null) && ajax.handle !== (data.product || data).handle))
        throw Error("Conflicting variant identities.");
      for (const [i, v] of product.variants.entries()) {
        const live = byId.get(v.id),
          original = (data.product || data).variants[i];
        if (discovery && original.price_currency !== "INR")
          throw Error("Cannot verify market currency.");
        if (discovery && live && live.price !== require("./pricing").hundredths(v.sourcePrice, "price", 1e10))
          throw Error("Cannot verify price match.");
        if (
          !live ||
          !Number.isSafeInteger(v.id) ||
          ((discovery || original.product_id != null) && original.product_id !== product.id) ||
          (live.product_id != null && live.product_id !== product.id) ||
          (discovery ? live.sku !== original.sku : (live.sku ?? "") !== (original.sku ?? "")) ||
          ["option1","option2","option3"].some(k=>(live[k]??"") !== (original[k]??"")) ||
          original.price_currency !== "INR" ||
          source.currency !== "INR" ||
          live.price !==
            require("./pricing").hundredths(v.sourcePrice, "price", 1e10) ||
          live.quantity_rule?.max === 0 ||
          typeof live.available !== "boolean"
        )
          throw Error("Cannot verify this offer.");
        // Ajax can impose conditions absent from the catalogue. Preserve
        // either source's restriction for the split publisher and checkout.
        if (live.requires_selling_plan || restrictedPrice(live) || live.quantity_rule?.min > 1) {
          if (!source.mrpRequired || !require("./verifiedOptions").canSplit(source))
            throw Error("Cannot verify this offer.");
          v.conditionalPrice = true;
        }
        applyAjaxComparison(source, product, v, ajax, live);
        const restriction = require("./deferredStock").guard({ ...original, ...live }, ajax);
        Object.assign(v, restriction);
        v.availability = !v.stockRestriction && ajax.available !== false &&
          (data.product || data).available !== false && original.available !== false && live.available;
      }
      if (discovery) require("./media").complete(product,ajax);
    }
    await require("./pageMrp").verifyLive(product, source, listing, reader);
    product.fulfillmentReady = source.dispatchConfirmed === true;
    return product;
  }
  return data;
}

function apiPage(source, n) {
  if (source.platform === "shopify") return "/products.json?limit=50&page=" + n;
  if (source.platform === "woocommerce")
    return "/wp-json/wc/v3/products?status=publish&per_page=50&page=" + n;
  return (
    "/rest/V1/products?searchCriteria[pageSize]=50&searchCriteria[currentPage]=" +
    n
  );
}
async function detect(source, reader = read) {
  if (source.feed)
    return { platform: "feed", feed: secureUrl(source.feed, source.origin) };
  const { buffer } = await require("./crawl").fetchPage(
    source,
    source.origin,
    HTML_TYPES,
    reader,
  );
  const html = buffer.toString();
  return detectWebsite(source, html);
}
function detectWebsite(source, html) {
  require("./sourceHealth").rejectChallenge(html);
  for (const [tag] of html.matchAll(/<link\b[^>]{1,2048}>/gi)) {
    if (!/rel=["'](?:product-feed|gymdrobe-catalogue)["']/i.test(tag)) continue;
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1];
    if (href) {
      const feed = gaps.usableAddress(href, source.origin);
      if (!feed) throw Error("Use a public catalogue feed on the approved origin.");
      return { platform: "feed", feed };
    }
  }
  if (/cdn\.shopify\.com|Shopify\.shop\b/i.test(html))
    return { platform: source.credential ? "shopify-admin" : "shopify" };
  if (/woocommerce|wp-content\/plugins\/woocommerce/i.test(html))
    return { platform: "woocommerce" };
  if (/Magento_|mage\/cookies/i.test(html)) return { platform: "magento" };
  if (
    /cdn\d*\.bigcommerce\.com|\bBigCommerce\.Stencil\b/i.test(html) ||
    /\.mybigcommerce\.com$/.test(new URL(source.origin).hostname)
  )
    return { platform: "bigcommerce" };
  return { platform: "sitemap" };
}
function structured(html, url) {
  const nodes = [];
  for (const m of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi,
  )) {
    try {
      for (const n of [].concat(JSON.parse(m[1])))
        nodes.push(...[].concat(n?.["@graph"] || n));
    } catch {}
  }
  return nodes
    .filter((n) => [].concat(n?.["@type"]).includes("Product"))
    .map((p) => {
      const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
      return {
        id: p.productID || p.sku || url,
        ...facts(p),
        ...variantAxes(["pack","weight","flavour","flavor"].map(name=>({name,value:p[name]}))),
        ...(p.gtin || p.gtin13 || p.gtin14 || p.gtin12 || p.gtin8 ?
          {barcode:p.gtin || p.gtin13 || p.gtin14 || p.gtin12 || p.gtin8} : {}),
        sku: p.sku,
        url,
        name: p.name,
        category: p.category,
        brand: p.brand?.name || p.brand,
        description: p.description,
        images: []
          .concat(p.image || [])
          .map((i) => (typeof i === "string" ? i : i?.url || i?.contentUrl)).filter(Boolean),
        mrpEvidence:[...(metadata(p).mrpEvidence||[]),...(metadata(offer).mrpEvidence||[])],
        ...priceFlags(offer),
        sourcePrice: offer?.price,
        regularPrice: require("./offers").structuredList(offer),
        saleStart: offer?.validFrom,
        saleEnd: offer?.priceValidUntil ?? offer?.validThrough,
        currency: offer?.priceCurrency,
        stock: offer?.inventoryLevel?.value,
        availability: /(?:^|\/)OutOfStock$/i.test(offer?.availability)
          ? false
          : /(?:^|\/)InStock$/i.test(offer?.availability)
            ? true
            : undefined,
        ...require("./deferredStock").guard(offer || {}),
        unsupported: Array.isArray(p.offers) && p.offers.length !== 1,
      };
    });
}
async function bulkPage(source, cursor, reader, etag, job, coverage) {
  if (source.platform === "shopify-admin")
    return require("./shopifyAdmin").page(source, cursor, reader);
  if (source.platform === "feed") {
    const url = secureUrl(cursor || source.feed, source.origin);
    const types = [...JSON_TYPES, ...XML_TYPES, "text/csv", "application/csv"];
    const publicFeed = source.privateDraft || source.discoveredFeed;
    if (publicFeed && !gaps.usableAddress(url, source.origin))
      throw Error("Use a public catalogue feed on the approved origin.");
    const result = publicFeed
      ? await require("./crawl").fetchPage(source, url, types, reader, etag)
      : await reader(source, url, types, { etag });
    if (result.notModified) {
      if (!etag || cursor || result.etag !== etag)
        throw Error("Unexpected conditional catalogue response.");
      return { rows: [], next: null, etag, notModified: true };
    }
    if (HTML_TYPES.includes(result.type) || /^\s*<(?:!doctype\s+html|html|form)\b/i.test(result.buffer.subarray(0,512).toString())) {
      require("./sourceHealth").rejectChallenge(result.buffer.toString());
      throw Object.assign(Error("A website was returned instead of a catalogue."),{code:"HOMEPAGE"});
    }
    let data;
    try {
      data = decodeRows(result.buffer, result.type, source, url);
    } catch (error) {
      // An unusable publicly advertised representation can fall back to
      // permitted site metadata. Do not fall back on authentication errors.
      if (!source.privateDraft || source.credential || !coverage ||
          !(error instanceof SyntaxError || /Unrecognized XML|Feed needs a products|Invalid CSV/.test(error.message))) throw error;
      gaps.issue(coverage,"invalidResponse");
      return require("./discovery").sitemap(source,JSON.stringify(gaps.transition(coverage,source,true)),reader,job);
    }
    if (data.rows.length > 2000)
      throw Error("Split large feeds into pages of 2,000 products or fewer.");
    return {
      total: data.total,
      rows: data.rows,
      next: data.next ? gaps.continuation(data.next, source.origin) : null,
      // An empty HTTP 200 response with an ETag cannot refresh prior stock.
      etag: data.next || !data.rows.length ? null : result.etag,
    };
  }
  const linkedCursor = cursor && /^https:\/\//i.test(cursor);
  const n = linkedCursor ? null : Number(cursor || 1);
  const address = linkedCursor
    ? secureUrl(cursor, source.origin)
    : apiPage(source, n);
  let result,body;
  const publicApi = !source.credential && !source.feed;
  try {
    result = source.platform === "shopify" || publicApi
      ? await require("./crawl").fetchPage(source,address,JSON_TYPES,reader)
      : await reader(source,address,JSON_TYPES);
    body = JSON.parse(result.buffer.toString());
  } catch(error) {
    const {sitemap,unavailable}=require("./discovery");
    if (!publicApi || !(unavailable(error) || error instanceof SyntaxError)) throw error;
    return sitemap(source, coverage?.passes ? JSON.stringify(gaps.transition(coverage,source,true)) : null,reader,job);
  }
  const items =
    source.platform === "shopify"
      ? body?.products
      : source.platform === "magento"
        ? body?.items
        : body;
  if (publicApi && (!Array.isArray(items) || (!cursor && !items.length)))
    return require("./discovery").sitemap(source,
      coverage?.passes ? JSON.stringify(gaps.transition(coverage,source,true)) : null, reader, job);
  if (!Array.isArray(items))
    throw Error(
      "Unexpected partner response. Check catalogue read access or configure an authorized feed.",
    );
  const convert = { shopify, woocommerce: woo, magento }[source.platform];
  if (!convert) throw Error("Unsupported partner platform.");
  const rows = [];
  for (const item of items) {
    try {
      const row = source.platform === "woocommerce"
        ? await wooDetails(item, source, reader)
        : convert(item, source);
      if (coverage && source.platform === "shopify") {
        const count = item.variants_count ?? item.variant_count;
        if (Number.isSafeInteger(count) && count !== row.variants?.length) {
          row.missingVariants = true;
          row.expectedVariantCount = count;
        }
        for (const [i,o] of (item.options || []).entries()) {
          if (!Array.isArray(o?.values)) continue;
          const available = new Set(item.variants?.map(v => v["option"+(i+1)]));
          for (const value of o.values) {
            if (available.has(value)) continue;
            row.missingVariants = true;
            const key = /^colou?r$/i.test(o.name) ? "color" : /^size$/i.test(o.name) ? "size" : null;
            if (key) (row.expectedChoices ??= []).push([key,value]);
          }
        }
      }
      rows.push(row);
    } catch (error) {
      if (error.retryAfterMs != null || [401,403,429].includes(error.httpStatus)) throw error;
      if (!coverage && !(error instanceof TypeError || error instanceof SyntaxError)) throw error;
      // Preserve the source key for diagnostics / a permitted item-level read.
      // The rest of the catalogue must not disappear behind one malformed option.
      const link = source.platform === "shopify" && /^[a-z0-9_-]+$/i.test(item?.handle || "")
        ? "/products/" + item.handle : item?.permalink;
      rows.push({id:item?.id,url:link,unsupported:true});
    }
  }
  const nextLink = result.link?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
  const total =
    body?.total_count ?? body?.total ??
    (result.total && /^\d+$/.test(result.total)
      ? Number(result.total)
      : undefined);
  return {
    rows,
    ...(Number.isSafeInteger(total) ? { total } : {}),
    next: nextLink
      ? gaps.continuation(nextLink, source.origin)
      : !linkedCursor && items.length >= 50
        ? String(n + 1)
        : null,
  };
}
async function page(source, cursor, reader = read, etag, job) {
  const discovery = require("./discovery");
  const state = cursor?.[0] === "{" ? JSON.parse(cursor) : null;
  if (source.privateDraft && source.entryUrl && !cursor && !source.feed &&
      new URL(source.entryUrl,source.origin).href !== source.origin + "/") {
    const entry = gaps.usableAddress(source.entryUrl,source.origin);
    if (!entry) throw Error("Use a public product or collection URL.");
    return require("./collectionPages").collectionPage(source,
      { pending:[entry], seen:[], direct:true }, reader, structured);
  }
  if (source.platform === "sitemap" || source.platform === "bigcommerce" ||
      (state && !state.coverage?.bulk))
    return discovery.sitemap(source,cursor,reader,job);

  const coverage = gaps.eligible(source,job) ? state?.coverage || gaps.start() : null;
  const result = await bulkPage(source,state?.coverage?.bulk || cursor,reader,etag,job,coverage);
  if (!coverage || result.method === "page" || result.discoveryMethod || result.notModified)
    return {method:"bulk", ...result};
  return gaps.bulk(source,coverage,result);
}
module.exports = {
  liveProduct,
  page,
  detect, detectWebsite,
  xmlTree,decodeRows,
  structured,
  shopify,
  woo,
  magento,
};
