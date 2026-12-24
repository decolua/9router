export default {
  id: "freepi",
  priority: 85,
  alias: "fp",
  aliases: ["freepi", "free-pi"],
  uiAlias: "fp",
  display: {
    name: "FreePI",
    icon: "auto_awesome",
    color: "#3B82F6",
    textIcon: "FP",
    website: "https://freepi.ai",
    notice: {
      signupUrl: "https://freepi.ai",
      apiKeyUrl: "https://freepi.ai/dashboard/api",
    },
  },
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  hasFree: true,
  features: {
    usage: true,
  },
  modelsFetcher: {
    url: "https://api.freepi.ai/client-version",
    type: "freepi",
  },
  transport: {
    // CLI backend (OAuth connections). The official free-pi-cli is at 0.6.45 as of
    // 2026-12-24; 9router still bumps this automatically when upstream names a
    // newer minimum in a 426.
    baseUrl: "https://api.freepi.ai/v1/chat/completions",
    // No GET validateUrl on purpose: /me and /me/stats reject CLI tokens with 401
    // "invalid or expired token" even when chat completions succeed (verified), so
    // any GET-based probe marks a healthy account dead. Validation is a 1-token
    // completion in app/api/providers/[id]/test/testUtils.js.
    headers: {
      "x-client-version": process.env.FREEPI_CLI_VERSION || "0.6.45",
    },
  },
  // Official Inference API used by API-key connections (authType "apikey").
  // The CLI backend answers 426 {"code":"upgrade_required"} for anything that is
  // not the official CLI, so API-key rows go here instead: OpenAI-compatible
  // Chat Completions, Authorization: Bearer <dashboard API key>, no ads handshake.
  // Model list is public (GET /v1/models returns deepseek-v4.1-flash today).
  // Implemented in open-sse/executors/freepi.js (isFreePiInferenceCredential).
  inference: {
    baseUrl: "https://inference.freepi.ai/v1",
    chatUrl: "https://inference.freepi.ai/v1/chat/completions",
    modelsUrl: "https://inference.freepi.ai/v1/models",
    apiKeyUrl: "https://freepi.ai/dashboard/api",
    defaultModel: "deepseek-v4.1-flash",
  },
  oauth: {
    deviceUrl: "https://api.freepi.ai/auth/github/device",
    consentUrl: "https://api.freepi.ai/auth/consent",
    tokenUrl: "https://api.freepi.ai/auth/token",
    userInfoUrl: "https://api.freepi.ai/me/stats",
  },
  // `inferenceApi: true` marks the models the official Inference API serves today
  // (GET /v1/models); everything else needs the CLI transport (OAuth login).
  models: [
    { id: "particle", name: "Particle-1", isFree: true },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", isFree: true, inferenceApi: true },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", isFree: true },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", isFree: true },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "deepseek-v4.1-flash-1017-ultrafast", name: "DeepSeek V4.1 Flash 600tps" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
    { id: "gpt-oss-20b", name: "GPT-OSS 20B" },
    { id: "hy4-flash", name: "Hy4 Flash" },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "ling-3.0-flash", name: "Ling 3.0 Flash" },
    { id: "ling-3.1-flash", name: "Ling 3.1 Flash" },
    { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash" },
    { id: "qwen3.5-35b-darkbloom", name: "Qwen3.5 35B (Darkbloom)" },
    { id: "qwen3.6-plus-uncensored", name: "Qwen 3.6 Plus Uncensored" },
    { id: "qwen3.7-flash", name: "Qwen 3.7 Flash" },
    { id: "solar-mini-4", name: "Solar Mini 4" },
    { id: "solar-pro-4", name: "Solar Pro 4" },
    { id: "abliterated-large-flash", name: "Abliterated Large Flash" },
    { id: "abliterated-large-v2", name: "Abliterated Large V2" },
    { id: "gemma-4-uncensored", name: "Gemma 4 Uncensored" },
    { id: "glm-4.7-flash-heretic", name: "GLM 4.7 Flash Heretic" },
    { id: "uncensored-1.2", name: "Uncensored 1.2" },
    // Upstream catalogue 2026-11-28: three models the static list never had, so routing
    // to them failed before it left the router (`model not found`).
    { id: "deepseek-v4.1-flash-abliterated", name: "DeepSeek V4.1 Flash Abliterated" },
    { id: "inkling-2-mini", name: "Inkling 2 Mini" },
    { id: "ultra-ultra-fast-credits", name: "Ultra Ultra Fast (credits)" },
  ],
};
