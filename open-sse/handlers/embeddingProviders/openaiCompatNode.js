// Custom node providers (openai-compatible-* / custom-embedding-*) — baseUrl & customHeaders from credentials
import createOpenAIEmbeddingAdapter from "./openai.js";
import { buildCompatibleEndpointUrl, mergeCustomHeaders } from "../../utils/compatibleHeaders.js";

const baseAdapter = createOpenAIEmbeddingAdapter("openai");

export default {
  ...baseAdapter,
  buildUrl: (_model, creds) => {
    const rawBaseUrl = creds?.providerSpecificData?.baseUrl || "https://api.openai.com/v1";
    return buildCompatibleEndpointUrl(rawBaseUrl, "/embeddings") || "https://api.openai.com/v1/embeddings";
  },
  buildHeaders: (creds) => {
    const headers = baseAdapter.buildHeaders(creds);
    return mergeCustomHeaders(headers, "openai-compatible-", creds);
  },
};
