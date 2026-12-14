# Product reviews

The product page loads GymDrobe and external reviews separately as it approaches the viewport. A catalogue preview is readable under the same public visibility predicate as product details. Archived products remain inaccessible. The importer and checkout have no dependency on a review source.

## Connecting an approved export

Use the same private server environment setting `GYMDROBE_REVIEW_FEEDS` on the API and the partner worker. Unset means off. Set a JSON array with at most one entry per authorized connection. Example for a fictional brand

```json
[{
  "connection":"111111111111111111111111",
  "supplier":"222222222222222222222222",
  "origin":"https://brand.example",
  "source":"Brand · Judge.me",
  "rights":"reviews",
  "feed":"https://brand.example/partner/reviews.json",
  "evidence":"signed agreement reference and scope",
  "until":"2027-01-01T00:00:00Z",
  "allowAliases":false,
  "allowMedia":false
}]
```

Before configuring a connection, verify the agreement authorizes the named source, export endpoint, region, exact catalogue, display fields, expiry, retention and refresh interval. Store evidence privately. This setting records an operator decision. The software cannot infer licences. Use only a dedicated authorized HTTPS export. Do not put account passwords or customer identifiers in the URL. Platform review tools such as Judge.me, Loox, Stamped, Yotpo, Reviews.io and WooCommerce require the supplier or an approved connector to provide the normalized snapshot below. Native provider accounts and scraping are outside this connector.

* `reviews` allows public review text. Only enable `allowAliases` for approved public pseudonyms. The supplier must redact private information before export. The additional text filter rejects contact-like or HTML text. To allow approved media, configure `allowMedia: true` and an exact `mediaOrigin`, such as `https://media.brand.example`. Serve public, moderated files without personal metadata, redirects or URL query parameters. Each attachment must additionally specify `approved: true`. The storefront loads the media from that origin. Confirm privacy and CSP requirements first.
* `aggregate` accepts only a rating summary for each exact product. Use `{"externalId":"X","count":8,"rating":4.1}` inside `products`. No text, media or individual reviews are stored.
* `link` uses the connected product's same-origin canonical URL, without its query or fragment. Omit the feed. Use only with permission to link.

The complete snapshot must identify the original brand and the exact PartnerListing.externalId. Supply unique stable review IDs across the whole connection. The example is an isolated format illustration.

```json
{
  "origin":"https://brand.example",
  "complete":true,
  "products":[
    {
      "externalId":"X",
      "reviews":[
        {
          "id":"R1",
          "published":true,
          "rating":3,
          "date":"2025-08-01T05:12:00Z",
          "title":"Fit",
          "comment":"Runs small.",
          "publicAlias":"R",
          "size":"M",
          "color":"Red",
          "verifiedPurchase":true,
          "helpful":2,
          "media":[{"kind":"photo","url":"https://media.brand.example/r1.webp","approved":true}]
        }
      ]
    }
  ]
}
```

External video attachments use `kind: "video"`. The endpoint must return JSON of at most 3,000,000 bytes with no redirects. Maximum 10,000 groups per export. Never send a partial snapshot marked complete. Rows omitted from the next valid snapshot disappear, including all rows when `products` is empty. An invalid export keeps the existing snapshot until its freshness deadline. Signed-off exports are refreshed hourly in the embedded or standalone partner worker. Failures retry after 15 minutes. Reads require a current grant, a matching active connection, and snapshot age under 24 hours. Pause the connection to stop display immediately. Remove a revoked grant from every service and restart them. Configuration changes invalidate old data. Provision the TTL index from `utils/reviewImports.js` if production disables automatic indexing. Historical snapshots are removed by MongoDB's TTL monitor.

## Native feedback and moderation

Authenticated accounts may submit one review per active product after a non-demo order is delivered. Size and colour come from the latest matching order. Native uploads support a single JPEG, PNG or WebP under 650 KB and 16 MP. The API re-encodes the image without metadata. Native video upload needs a separate approved video service. Sign-in enables voting and reporting. A report queues human review without changing the rating.

Administrator API endpoints require the existing bearer token and admin role.

* GET `/api/products/admin/reviews/reported` lists up to 50 reported reviews in oldest-first order.
* PUT `/api/products/admin/reviews/:reviewId` accepts `{"hide":true}` to hide a review, or `{"hide":false}` to dismiss reports or restore a hidden review. Both resolve outstanding reports. Hidden comments and photos disappear on the next read. Summaries exclude hidden ratings.
* Public GET `/api/products/:id/reviews` returns native rows plus `brand`, a source link, aggregate, attributed review page or null. Use `brandPage=2` and `photos=1` for external pagination and photo filtering. Authenticated `mine=1` adds only the caller's own review and voted review IDs.

Run `node tests/review-import.test.js` and `node tests/integration/reviews.cjs` with the project's disposable loopback MongoDB fixture URI. No remote feeds are contacted by these tests.
