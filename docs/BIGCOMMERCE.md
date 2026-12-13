# Importing an authorised BigCommerce catalogue

## Connect once

Paste the official store homepage into the brand importer. GymDrobe prefers an advertised same-origin product feed. For a recognised BigCommerce storefront it can also read permitted public sitemaps beginning at `/xmlsitemap.php`, with a standard sitemap fallback on 404. Public structured data may leave products under review when it lacks variant, MRP or live inventory evidence.

For reliable fulfilment, use the existing supplier feed setting. Ask the supplier to expose a read-only, INR BigCommerce V3 catalogue export or proxy on the approved HTTPS store origin. An example feed path is `/partner/v3/catalog/products?include=variants,images,custom_fields,modifiers`. The supplier must scope the feed and detail endpoint to authorised products. BigCommerce account tokens stay on the supplier server. Never paste one into a URL. The adapter does not call the cross-origin BigCommerce management API.

## Data contract

- Return JSON with a `data` array, at most 2,000 products per page, and `meta.pagination` with `total`, `current_page`, `total_pages` and optional `links.next`. A custom export path should include `"platform": "bigcommerce"` on each page.
- Provide matching numeric IDs, SKU, `custom_url.url`, current INR prices in rupees, visibility, availability, tracked inventory, images, modifiers and complete variants including option labels. Use `variants: []` only for a simple product. Supply `category_name` and `brand_name` if available. Configure defaults in the connection where appropriate.
- Serve live product data as a single object in `data` at the V3 path followed by `/{productId}`. Custom paths need a same-origin `inventoryUrl` per item. A static export alone cannot verify checkout stock. Confirm the supplier's fulfilment arrangements in the brand setup.
- Use the exact approved CDN hosts in `PARTNER_MEDIA_HOSTS` for externally hosted product and colour images. Feed links, product links and detail requests stay on the approved store origin.
- Send explicit manufacturer MRP evidence in the product or variant fields, for example a custom field named `Maximum Retail Price`. The normal MRP rules apply. The adapter ignores `cost_price` and never infers MRP from `retail_price`, ordinary selling prices or a discount.
- Multi-option listings need independent tracked inventory per variant. Shared quantities, required customisations, unsupported order limits and ambiguous options need supplier clarification. The importer leaves these for review. A changed variant identity at checkout requires a fresh sync.

Run `node --test tests/partner-bigcommerce.test.js` to check controlled feed examples and storefront discovery.
