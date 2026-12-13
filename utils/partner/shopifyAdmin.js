"use strict";
const { selections, optionNames } = require("./selection");
const endpoint = "/admin/api/2026-10/graphql.json";
const mrpField = `
 mrpField:metafield(namespace:"custom",key:"mrp"){value type}
 maxRetailField:metafield(namespace:"custom",key:"maximum_retail_price"){value type}
 manufacturerField:metafield(namespace:"custom",key:"manufacturer_mrp"){value type}
`;
const { metadata } = require("./mrp");
// Keep the requested GraphQL cost bounded, including image and MRP fields.
const fields = `id title ${mrpField} descriptionHtml vendor productType onlineStoreUrl status publishedAt tags
 options { name }
 images(first:20){nodes{id url altText} pageInfo{hasNextPage endCursor}}
 variants(first:5){nodes{id image{id url altText} sku barcode ${mrpField} price compareAtPrice inventoryQuantity inventoryPolicy selectedOptions{name value}} pageInfo{hasNextPage endCursor}}`;
async function query(source, reader, document, variables) {
  const response = await reader(source, endpoint, ["application/json"], {
    graphql: { query: document, variables },
  });
  const result = JSON.parse(response.buffer.toString());
  if (result.errors?.length || !result.data)
    throw Error(
      "Shopify Admin could not read the catalogue. Verify approved product and inventory scopes.",
    );
  return result.data;
}
async function product(source, reader, p, currency) {
  if (!p) throw Error("Shopify product is no longer available.");
  const photos = [...p.images.nodes];
  let imagePage = p.images.pageInfo;
  while (imagePage.hasNextPage) {
    const result = await query(
      source,
      reader,
      `query($id:ID!,$cursor:String!){product(id:$id){images(first:100,after:$cursor){nodes{id url altText} pageInfo{hasNextPage endCursor}}}}`,
      { id: p.id, cursor: imagePage.endCursor },
    );
    const next = result.product?.images;
    if (
      !next ||
      !imagePage.endCursor ||
      next.pageInfo.endCursor === imagePage.endCursor ||
      photos.length + next.nodes.length > 500
    )
      throw Error("Shopify image pagination is incomplete.");
    photos.push(...next.nodes);
    imagePage = next.pageInfo;
  }
  const offers = [...p.variants.nodes];
  let cursor = p.variants.pageInfo;
  while (cursor.hasNextPage) {
    const data = await query(
      source,
      reader,
      `query($id:ID!,$cursor:String!){product(id:$id){variants(first:100,after:$cursor){nodes{id image{id url altText} sku barcode ${mrpField} price compareAtPrice inventoryQuantity inventoryPolicy selectedOptions{name value}} pageInfo{hasNextPage endCursor}}}}`,
      { id: p.id, cursor: cursor.endCursor },
    );
    const next = data.product?.variants;
    if (
      !next ||
      next.pageInfo.endCursor === cursor.endCursor ||
      offers.length + next.nodes.length > 2500
    )
      throw Error("Shopify variant pagination is incomplete.");
    offers.push(...next.nodes);
    cursor = next.pageInfo;
  }
  const axes = optionNames(p.options).map((o) => o.name);
  const choices = source.repairEnabled
    ? offers.map((v) => selections(optionNames(v.selectedOptions), axes))
    : null;
  return {
    id: p.id,
    name: p.title,
    ...metadata(p),
    brand: p.vendor,
    category: p.productType,
    url: p.onlineStoreUrl,
    description: p.descriptionHtml,
    launchedAt: p.publishedAt,
    tags: p.tags,
    ...(choices?.length
      ? { labels: choices[0].labels, optionNames: axes }
      : {}),
    images: photos.map((i) => i.url),
    colorImages: require("./media").galleries(
      offers.map((v, i) => ({
        id: v.id,
        color: choices
          ? choices[i].color
          : v.selectedOptions.find((o) => /^colou?r$/i.test(o.name))?.value,
        image: v.image,
      })),
      photos,
      p.id,
    ),
    currency,
    inventoryUrl: endpoint,
    fulfillmentReady:
      p.status === "ACTIVE" &&
      Boolean(p.onlineStoreUrl) &&
      source.dispatchConfirmed === true,
    unsupported: choices
      ? choices.some((choice) => choice.invalid)
      : p.options.some((o) => !/^size$|^colou?r$|^title$/i.test(o.name)),
    variants: offers.map((v, i) => ({
      id: v.id,
      sku: v.sku,
      barcode: v.barcode,
      ...metadata(v),
      compareAtPrice: v.compareAtPrice,
      sourcePrice: v.price,
      regularPrice: v.compareAtPrice,
      stock: v.inventoryQuantity,
      ...require("./deferredStock").guard(v,p),
      size: choices
        ? choices[i].size
        : v.selectedOptions.find((o) => /^size$/i.test(o.name))?.value || "",
      color: choices
        ? choices[i].color
        : v.selectedOptions.find((o) => /^colou?r$/i.test(o.name))?.value || "",
    })),
  };
}
async function page(source, cursor, reader) {
  const data = await query(
    source,
    reader,
    `query($cursor:String){shop{currencyCode} products(first:10,after:$cursor,sortKey:ID){nodes{${fields}} pageInfo{hasNextPage endCursor}}}`,
    { cursor: cursor || null },
  );
  const rows = [];
  for (const p of data.products.nodes) {
    if (!p.onlineStoreUrl) continue;
    rows.push(await product(source, reader, p, data.shop.currencyCode));
  }
  return {
    rows,
    next: data.products.pageInfo.hasNextPage
      ? data.products.pageInfo.endCursor
      : null,
  };
}
async function live(source, id, reader) {
  const data = await query(
    source,
    reader,
    `query($id:ID!){shop{currencyCode} product(id:$id){${fields}}}`,
    { id },
  );
  return product(source, reader, data.product, data.shop.currencyCode);
}
module.exports = { page, live, endpoint };
