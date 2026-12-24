// Ainestra Cloud (api.ainestracloud.com) — multi-vendor LLM & multimodal gateway.
// Public pricing catalog: https://api.ainestracloud.com/api/v1/pricing/public
// Supported lanes:
//   GET  https://api.ainestracloud.com/v1/models            -> Bearer key-scoped model list
//   POST https://api.ainestracloud.com/v1/chat/completions  -> OpenAI Chat Completions (Bearer)
//   POST https://api.ainestracloud.com/v1/messages          -> Anthropic Messages (Bearer / x-api-key)
//   POST https://api.ainestracloud.com/v1/responses         -> OpenAI Responses (Bearer)

export default {
  id: "ainestra",
  priority: 125,
  alias: "ainestra",
  aliases: ["ain", "ainestracloud"],
  uiAlias: "ain",
  display: {
    name: "Ainestra Cloud",
    icon: "hub",
    color: "#2563EB",
    textIcon: "AI",
    website: "https://ainestracloud.com",
    notice: {
      text: "Ainestra Cloud unified gateway (api.ainestracloud.com): single-key access to OpenAI, Anthropic, DeepSeek, GLM, and Kimi models across OpenAI Chat Completions, Responses, and Anthropic Messages endpoints.",
      apiKeyUrl: "https://api.ainestracloud.com/keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://api.ainestracloud.com/v1/chat/completions",
    validateUrl: "https://api.ainestracloud.com/v1/models",
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
  },
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.ainestracloud.com/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://api.ainestracloud.com/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true },
    },
    {
      format: "openai-responses",
      baseUrl: "https://api.ainestracloud.com/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
  ],
  models: [
    { id: "claude-opus-4-8", name: "Claude Opus 4.8" },
    { id: "claude-fable-5", name: "Claude Fable 5" },
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    { id: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "glm-5.2", name: "GLM-5.2" },
    { id: "kimi-k3", name: "Kimi K3" },
  ],
  passthroughModels: true,
};
