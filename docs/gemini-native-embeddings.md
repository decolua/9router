# Native Gemini embeddings

POST /v1beta/models/gemini-embedding-001:embedContent with a 9Router key in x-goog-api-key.

```json
{"content":{"parts":[{"text":"Hello"}]},"taskType":"RETRIEVAL_QUERY"}
```

For :batchEmbedContents send a requests array of these objects. The path selects the model for every entry. The response preserves the provider's embedding or ordered embeddings. The gemini/ prefix is optional.

[Gemini embeddings](https://ai.google.dev/api/embeddings)
