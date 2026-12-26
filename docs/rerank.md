# Rerank documents

`POST /v1/rerank` ranks a list of documents by relevance to a query. Configure a Cohere or Voyage AI connection in 9Router and pass your 9Router API key in the `Authorization` header. The request uses the upstream API key stored in the selected connection and respects the 9Router key's model allowlist.

```bash
curl http://localhost:20128/v1/rerank \
  -H "Authorization: Bearer $NINEROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "cohere/rerank-v5.0-fast",
    "query": "What is the capital of France?",
    "documents": ["Madrid is the capital of Spain.", "Paris is the capital of France."],
    "top_n": 1
  }'
```

Use `GET /v1/models/rerank` to list the rerank models available to your API key. Pass a model ID from that list or a configured model alias. Both providers require `model`, `query` and a non-empty `documents` array of strings.

| Provider | Example models | Optional fields | Successful response |
| --- | --- | --- | --- |
| Cohere | `cohere/rerank-v5.0-pro`, `cohere/rerank-v5.0-fast` | `top_n`, `max_tokens_per_doc`, `relevant_spans`, `priority` | Cohere v2 response with ranked `results` and any `id` and `meta` fields returned by Cohere |
| Voyage AI | `voyage-ai/rerank-2.5`, `voyage-ai/rerank-2.5-lite` | `top_k`, `return_documents`, `truncation` | Voyage v1 response with ranked `data`, `model` and `usage` |

Each result's `index` refers to its position in the original `documents` array. Provider-specific options follow the [Cohere Rerank API](https://docs.cohere.com/v2/reference/rerank) and [Voyage AI Reranker API](https://docs.voyageai.com/reference/reranker-api). Cohere callers can also send the optional `X-Client-Name` header.
