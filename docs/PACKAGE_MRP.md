# MRP evidence from supplier packaging

Use this optional offline fallback for batches of authorized packaging photos. The automatic importer uses explicitly labelled product information and authorized supplier sources first. Public product photography normally shows neither the packaging nor the exact SKU.

1. Download the brand's variant CSV template from the importer. Keep the full template so repeated SKUs remain detectable.
2. Collect clear JPEG or PNG package label images in a directory. Each must show the variant SKU or barcode and an MRP line with an explicit INR currency marker. Use up to 2,500 images per batch, each at most 8 MB and 20 megapixels.
3. On a local machine with the backend dependencies and Tesseract with English data installed, run `node scripts/packageMrp.cjs template.csv labels/ review.csv`. Photos stay local. No deployment changes or paid service are needed.
4. Review the suggested amounts against the authorized labels, SKU, variant and validity period. Copy only confirmed amounts from **Suggested INR** to **MRP**. Leave other MRP cells empty. Upload the CSV in the brand's supplier price list and review the preview before approval.

The summary reports the number of photos checked, suggestions and failed checks. A failed check means the photo could not be read or the recognition engine failed. A readable label with insufficient evidence leaves the suggestion blank. Run `node tests/package-mrp.test.js` to check the local OCR setup with a synthetic package label. The test skips when Tesseract or its English data is unavailable.

The tool requires an exact, unique identifier and agreement between two text recognition modes. Different readings, duplicate SKUs, unrecognized labels and missing identifiers leave a blank suggestion. Automated suggestions never write to the catalogue. Keep the source documents with the supplier approval record.

Recurring supplier feeds can supply a JSON products array or XML products containing variants. Include the product ID and stable variant ID or SKU, plus an explicit MRP for each distinct option. An invalid amount blocks the matched item. Ambiguous identities and malformed exports can require a corrected feed.

## Official supplier PDF price lists

On a local machine with the backend dependencies and an up-to-date Poppler `pdftotext`, run `node scripts/pdfMrp.cjs template.csv prices.pdf review.csv`. Use the brand's complete variant template and an authorized, text-based PDF, up to 12 MB each. Each page must contain just the same table with at least two spaces between extracted columns. Include SKU, barcode (GTIN or EAN), or both, followed by a clearly labelled INR maximum retail price.

```text
SKU         GTIN                MRP (INR)
TEE-XS      00012345600012      1,199.50
TEE-S       036000291452        899
```

All identifiers must match the same unique variant exactly. Scans, conflicting columns, repeated variants and ambiguous rows require a corrected list or a supplier CSV. Keep the PDF and reported SHA-256 hash with the evidence. Review each suggestion against the visible page, brand, variant, pack, India market and effective dates. Import identifiers as text to preserve leading zeros. The tool leaves **MRP** empty and publishes nothing. Copy only verified suggestions into **MRP** before uploading and reviewing the supplier price preview. Run `node tests/pdf-mrp.test.js` to check local extraction.
