import { resolveOllamaLocalHost } from "../../config/providers.js";

export default {
  buildUrl: (_model, creds, ctx) => {
    const rawHost = resolveOllamaLocalHost(creds);
    const host = String(rawHost || "")
      .replace(/\/+$/, "")
      .replace(/\/v1\/embeddings$/, "")
      .replace(/\/v1$/, "");
    return ctx?.ollamaEmbed ? `${host}/api/embed` : `${host}/v1/embeddings`;
  },
  buildHeaders: (creds) => {
    const headers = {
      "Content-Type": "application/json",
    };
    if (creds?.apiKey) {
      headers["Authorization"] = `Bearer ${creds.apiKey}`;
    }
    return headers;
  },
  buildBody: (model, { input, encoding_format, dimensions, ollamaEmbed }) => {
    if (ollamaEmbed) return { ...ollamaEmbed, model, input, dimensions };
    const body = { model, input };
    if (encoding_format) body.encoding_format = encoding_format;
    if (dimensions != null && dimensions !== "") {
      const dim = Number(dimensions);
      if (Number.isFinite(dim) && dim > 0) body.dimensions = dim;
    }
    return body;
  },
  normalizeNative: ({ embeddings, prompt_eval_count }, model) => ({
    object: "list",
    model,
    data: embeddings.map((embedding, index) => ({ object: "embedding", index, embedding })),
    ...(Number.isSafeInteger(prompt_eval_count) && {
      usage: { prompt_tokens: prompt_eval_count, total_tokens: prompt_eval_count },
    }),
  }),
  normalize: (responseBody) => responseBody,
};
