// NodeHelix (https://nodehelix.io): AI inference gateway with OpenAI Chat Completions
// and native Anthropic Messages APIs and IDR prepaid billing.
// Live-probed 2026-12-19:
//   GET  https://nodehelix.io/api/v1/models            → 200 (public catalog, no auth required)
//   POST https://nodehelix.io/api/v1/chat/completions  → 401 on invalid key (Bearer or x-api-key)
//   POST https://nodehelix.io/api/v1/messages          → 401 on invalid key (Bearer or x-api-key)
// Because /api/v1/models is public, validate/route.js and testUtils.js validate keys via a
// minimal authenticated POST to /api/v1/chat/completions.
// Only chat-capable LLM models are seeded below (non-chat image/video models in /api/v1/models
// are excluded from chat routing).

const nodehelix = {
  id: "nodehelix",
  priority: 120,
  alias: "nodehelix",
  aliases: [
    "nh",
  ],
  uiAlias: "nh",
  display: {
    name: "NodeHelix",
    icon: "hub",
    color: "#0D9488",
    textIcon: "NH",
    website: "https://nodehelix.io",
    notice: {
      text: "OpenAI-compatible and Anthropic Messages AI gateway with IDR billing. Supports DeepSeek, GLM, and Seed models with streaming, tool calling, and prompt caching.",
      apiKeyUrl: "https://nodehelix.io/dashboard/ai",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    // OpenAI-compatible default. `thinkingFormat` is deliberately omitted so each
    // model resolves its own wire format through providers/capabilities.js.
    baseUrl: "https://nodehelix.io/api/v1/chat/completions",
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
  },
  // Multi-endpoint: match the client's sourceFormat so no lossy translation runs.
  transports: [
    {
      format: "openai",
      baseUrl: "https://nodehelix.io/api/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://nodehelix.io/api/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true },
    },
  ],
  // Active LLM catalog verified against https://nodehelix.io/api/v1/models;
  // additional models added upstream are accepted via passthroughModels.
  models: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 1024000, maxOutputTokens: 32768 },
    { id: "deepseek-v4.1-flash-economy", name: "DeepSeek V4.1 Flash Economy", contextLength: 1024000, maxOutputTokens: 32768 },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", contextLength: 1024000, maxOutputTokens: 32768 },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", contextLength: 1048576, maxOutputTokens: 32768 },
    { id: "glm-5.4", name: "GLM 5.4", contextLength: 1024000, maxOutputTokens: 32768 },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", contextLength: 1024000, maxOutputTokens: 32768 },
    { id: "glm-5.2", name: "GLM 5.2", contextLength: 1024000, maxOutputTokens: 32768 },
    { id: "seed-2.1-turbo", name: "Seed 2.1 Turbo", contextLength: 256000, maxOutputTokens: 32768 },
    { id: "seed-2.0-pro", name: "Seed 2.0 Pro", contextLength: 256000, maxOutputTokens: 32768 },
    { id: "seed-2.0-lite", name: "Seed 2.0 Lite", contextLength: 256000, maxOutputTokens: 32768 },
    { id: "seed-2.0-mini", name: "Seed 2.0 Mini", contextLength: 256000, maxOutputTokens: 32768 },
    { id: "seed-2.0-code", name: "Seed 2.0 Code", contextLength: 262144, maxOutputTokens: 32768 },
  ],
  passthroughModels: true,
};

export default nodehelix;
