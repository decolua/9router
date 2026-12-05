export default {
  id: "sealion",
  priority: 120,
  alias: "sealion",
  aliases: [
    "sea-lion",
  ],
  uiAlias: "sealion",
  display: {
    name: "SEA-LION",
    icon: "waves",
    color: "#0077B6",
    textIcon: "SL",
    website: "https://sea-lion.ai",
    notice: {
      text: "SEA-LION is AI Singapore's family of large language models for Southeast Asian languages. A free trial key (one per user) is rate-limited to 10 requests/minute — suited to prototyping.",
      apiKeyUrl: "https://playground.sea-lion.ai/key-manager",
    },
  },
  category: "freeTier",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.sea-lion.ai/v1/chat/completions",
    validateUrl: "https://api.sea-lion.ai/v1/models",
  },
  // Seeds are the two chat models from the vendor's API guide
  // (https://docs.sea-lion.ai/guides/inferencing/api) and model pages,
  // cross-checked by an independent probe on 2026-12-04. /v1/models
  // requires a key (401 without one), so the per-account catalogue
  // cannot be enumerated publicly; SEA-Guard (classifier) and the
  // ModernBERT embedding model are not chat models and are not seeded.
  // Anything else an account can call is covered by passthroughModels.
  models: [
    { id: "aisingapore/Qwen-SEA-LION-v4.5-27B-IT", name: "Qwen SEA-LION v4.5 27B IT", contextLength: 262144 },
    { id: "aisingapore/Llama-SEA-LION-v3.5-70B-R", name: "Llama SEA-LION v3.5 70B R", contextLength: 131072 },
  ],
  passthroughModels: true,
};
