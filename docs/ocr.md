# Mistral document OCR

Send `POST /v1/ocr` through 9Router to extract text, images, tables, and structured annotations. Configure a Mistral API key in Providers and authenticate with your 9Router API key. For a restricted gateway key, add `mistral/mistral-ocr-latest` to its allowed models.

```bash
curl http://localhost:20128/v1/ocr \
  -H "Authorization: Bearer $NINEROUTER_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"document":{"type":"document_url","document_url":"https://example.com/report.pdf"},"pages":"0-2","include_blocks":true}'
```

`mistral-ocr-latest` is the default. You can also use `mistral-ocr-4-1` or `mistral-ocr-2512`, with an optional `mistral/` prefix. Supply a `document_url` or `image_url` as an HTTP(S) URL or base64 data URL. Mistral handles the extraction and 9Router returns the native response, including pages, annotations, and usage. Uploads identified by Mistral `file_id` require their owning account and are outside the shared gateway route. [Mistral OCR API reference](https://docs.mistral.ai/api/endpoint/ocr)
