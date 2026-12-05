export default {
  id: "freeinference",
  priority: 120,
  alias: "freeinference",
  aliases: [
    "free-inference",
  ],
  uiAlias: "freeinference",
  display: {
    name: "FreeInference",
    icon: "school",
    color: "#A51C30",
    textIcon: "FI",
    website: "https://freeinference.org",
    notice: {
      text: "Free OpenAI-compatible inference run by the MadSys Lab at Harvard SEAS for the research community. No credit card; the free quota renews daily at 00:00 UTC.",
      apiKeyUrl: "https://freeinference.org",
    },
  },
  category: "freeTier",
  authType: "apikey",
  transport: {
    baseUrl: "https://freeinference.org/v1/chat/completions",
    validateUrl: "https://freeinference.org/v1/models",
  },
  // Seeds are the three free chat models from the live public catalogue
  // (GET https://freeinference.org/v1/models, no auth, verified 2026-12-05)
  // and the vendor docs at https://doc.freeinference.org/models. The
  // catalogue also lists bge-m3, an embeddings-only model, which is not a
  // chat seed. Pro models are covered by passthroughModels.
  models: [
    { id: "glm-5.3-flash", name: "GLM-5.3 Flash", contextLength: 1000000 },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", contextLength: 1000000 },
    { id: "qwen3.6-35b", name: "Qwen3.6 35B", contextLength: 262144 },
  ],
  passthroughModels: true,
};
