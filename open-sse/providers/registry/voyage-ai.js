// https://docs.voyageai.com/reference/embeddings-api
export const voyageEmbedding = {
  maxInputs: 1000,
  inputTypes: ["query", "document"],
  defaultDimension: 1024,
};

const variableSize = {
  kind: "embedding",
  dimensions: voyageEmbedding.defaultDimension,
  outputDimensions: [256, 512, 1024, 2048],
};

export default {
  id: "voyage-ai",
  priority: 40,
  alias: "voyage-ai",
  uiAlias: "voyage",
  display: {
    name: "Voyage AI",
    icon: "data_array",
    color: "#0EA5E9",
    textIcon: "VG",
    website: "https://www.voyageai.com",
    notice: {
      apiKeyUrl: "https://dash.voyageai.com/api-keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: null,
  models: [
    { id: "voyage-3-large", name: "Voyage 3 Large", ...variableSize },
    { id: "voyage-4-large", name: "Voyage 4 Large", ...variableSize },
    { id: "voyage-4", name: "Voyage 4", ...variableSize },
    { id: "voyage-4-lite", name: "Voyage 4 Lite", ...variableSize },
    { id: "voyage-3.5", name: "Voyage 3.5", ...variableSize },
    { id: "voyage-3.5-lite", name: "Voyage 3.5 Lite", ...variableSize },
    { id: "voyage-code-3", name: "Voyage Code 3", ...variableSize },
    { id: "voyage-finance-2", name: "Voyage Finance 2", kind: "embedding" },
    { id: "voyage-law-2", name: "Voyage Law 2", kind: "embedding" },
    { id: "voyage-multilingual-2", name: "Voyage Multilingual 2", kind: "embedding" },
  ],
  serviceKinds: ["embedding"],
  embeddingConfig: { baseUrl: "https://api.voyageai.com/v1/embeddings" },
};
