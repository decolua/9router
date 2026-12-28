// Cloudflare Workers AI embeddings adapter.
// Most models (e.g. qwen3-embedding-0.6b, bge-m3) work on the OpenAI-compatible
// /ai/v1/embeddings endpoint, while multimodal/native models like embeddinggemma-2
// require /ai/run/{model} and wrap the OpenAI-style payload in `result`.
import { bearerAuth } from "./_base.js";

function usesNativeRunEndpoint(model) {
  return String(model || "").toLowerCase().includes("embeddinggemma");
}

function getAccountId(creds) {
  const accountId = creds?.providerSpecificData?.accountId;
  if (!accountId || !String(accountId).trim()) {
    throw new Error("cloudflare-ai requires accountId in providerSpecificData");
  }
  return String(accountId).trim();
}

export default {
  buildUrl: (model, creds) => {
    const accountId = getAccountId(creds);
    if (usesNativeRunEndpoint(model)) {
      return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
    }
    return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/embeddings`;
  },

  buildHeaders: (creds) => ({
    "Content-Type": "application/json",
    ...bearerAuth(creds),
  }),

  buildBody: (model, { input, encoding_format, dimensions }) => {
    if (usesNativeRunEndpoint(model)) {
      return { input };
    }
    const body = { model, input };
    if (encoding_format) body.encoding_format = encoding_format;
    if (dimensions != null && dimensions !== "") {
      const dim = Number(dimensions);
      if (Number.isFinite(dim) && dim > 0) body.dimensions = dim;
    }
    return body;
  },

  normalize: (responseBody, model) => {
    // /ai/run/{model} wraps the OpenAI-style list payload under `result`.
    const payload = responseBody?.result && typeof responseBody.result === "object"
      ? responseBody.result
      : responseBody;

    if (payload && Array.isArray(payload.data)) {
      return {
        object: payload.object || "list",
        data: payload.data,
        model: payload.model || model,
        ...(payload.usage ? { usage: payload.usage } : {}),
      };
    }

    return payload;
  },
};
