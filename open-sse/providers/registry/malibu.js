export default {
  id: "malibu",
  priority: 120,
  alias: "malibu",
  aliases: [
    "malibu-ai",
    "malibu-tech",
  ],
  uiAlias: "malibu",
  display: {
    name: "Malibu",
    icon: "wb_sunny",
    color: "#F76B57",
    textIcon: "ML",
    website: "https://malibu.tech",
    notice: {
      text: "OpenAI-compatible AI gateway with hardware-attested TEE privacy and zero data retention. Supports pay-as-you-go and flat-rate coding plans; GET /v1/models lists all available models.",
      apiKeyUrl: "https://malibu.tech/console",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://api.malibu.tech/v1/chat/completions",
    validateUrl: "https://api.malibu.tech/v1/models",
  },
  // Chat-capable models verified from live GET https://api.malibu.tech/v1/models
  // (2026-12-19, public unauthenticated catalog). Additional models are served
  // via passthroughModels. Because /v1/models is public, connection validation in
  // testUtils.js sends a minimal authenticated POST to /v1/chat/completions.
  models: [
    { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", contextLength: 1048576 },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 1048576 },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", contextLength: 1048576 },
    { id: "glm-5.3", name: "GLM 5.3", contextLength: 1048576 },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", contextLength: 131072 },
    { id: "glm-5.3-flash-uncensored", name: "GLM 5.3 Flash Uncensored", contextLength: 200000 },
    { id: "glm-5.3-uncensored", name: "GLM 5.3 Uncensored", contextLength: 1048576 },
    { id: "deepseek-v4.1-flash-1214-uncensored", name: "DeepSeek V4.1 Flash 1214 Uncensored", contextLength: 1000000 },
    { id: "deepseek-v4.1-flash-1214-uncensored-tee", name: "DeepSeek V4.1 Flash 1214 Uncensored (TEE)", contextLength: 1048576 },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextLength: 1048576 },
    { id: "kimi-k3", name: "Kimi K3", contextLength: 1048576 },
    { id: "qwen-4-35b-uncensored", name: "Qwen 4 35B Uncensored", contextLength: 1048576 },
    { id: "claude-opus-5.5", name: "Claude Opus 5.5", contextLength: 200000 },
    { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", contextLength: 200000 },
    { id: "gemini-4-neon", name: "Gemini 4 Neon", contextLength: 1000000 },
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", contextLength: 400000 },
    { id: "gpt-6-astra", name: "GPT-6 Astra", contextLength: 1050000 },
    { id: "grok-4.7", name: "Grok 4.7", contextLength: 500000 },
    { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", contextLength: 1048576 },
  ],
  passthroughModels: true,
};
