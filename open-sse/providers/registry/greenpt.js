export default {
  id: "greenpt",
  priority: 70,
  alias: "greenpt",
  display: {
    name: "GreenPT",
    icon: "eco",
    color: "#007C5D",
    textIcon: "GP",
    website: "https://www.greenpt.com/api",
    notice: {
      text: "EU endpoint. Plan keys support GLM-5.3 Flash and DeepSeek V4.1 Flash 1214. Embeddings require API credits.",
      apiKeyUrl: "https://account.greenpt.ai/api/keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.greenpt.ai/v1/chat/completions",
    validateUrl: "https://api.greenpt.ai/v1/models",
  },
  models: [
    { id: "glm-5.3-flash", name: "GLM-5.3 Flash" },
    { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" },
    { id: "glm-5.4", name: "GLM-5.4" },
    { id: "glm-5.3", name: "GLM-5.3" },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "green-embedding", name: "Green Embedding", kind: "embedding" },
    { id: "qwen3-embedding-8b", name: "Qwen3 Embedding 8B", kind: "embedding" },
  ],
  serviceKinds: ["llm", "embedding"],
  embeddingConfig: { baseUrl: "https://api.greenpt.ai/v1/embeddings" },
};
