export default {
  id: "fireworks",
  priority: 50,
  alias: "fireworks",
  display: {
    name: "Fireworks AI",
    icon: "local_fire_department",
    color: "#7B2EF2",
    textIcon: "FW",
    website: "https://fireworks.ai",
    notice: {
      apiKeyUrl: "https://fireworks.ai/account/api-keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.fireworks.ai/inference/v1/chat/completions",
    validateUrl: "https://api.fireworks.ai/inference/v1/models",
  },
  // Responses and Messages: https://docs.fireworks.ai/guides/response-api,
  // https://docs.fireworks.ai/tools-sdks/anthropic-compatibility
  transports: [
    {
      format: "openai-responses",
      baseUrl: "https://api.fireworks.ai/inference/v1/responses",
      thinkingFormat: "openai-responses",
    },
    {
      format: "claude",
      baseUrl: "https://api.fireworks.ai/inference/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true },
      thinkingFormat: "claude-budget",
    },
  ],
  models: [
    { id: "accounts/fireworks/models/deepseek-v3p1", name: "DeepSeek V3.1" },
    { id: "accounts/fireworks/models/deepseek-v4p1-flash-1214", name: "DeepSeek V4.1 Flash 1214" },
    { id: "accounts/fireworks/models/kimi-k3p1-pro", name: "Kimi K3.1 Pro" },
    { id: "accounts/fireworks/models/minimax-m3p1-flash", name: "MiniMax M3.1 Flash" },
    { id: "accounts/fireworks/models/llama-v3p3-70b-instruct", name: "Llama 3.3 70B" },
    { id: "accounts/fireworks/models/qwen3-235b-a22b", name: "Qwen3 235B" },
    { id: "nomic-ai/nomic-embed-text-v1.5", name: "Nomic Embed Text v1.5", kind: "embedding" },
  ],
  serviceKinds: ["llm", "embedding"],
  embeddingConfig: { baseUrl: "https://api.fireworks.ai/inference/v1/embeddings" },
};
