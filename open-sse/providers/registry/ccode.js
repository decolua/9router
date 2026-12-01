export default {
  id: "ccode",
  priority: 121,
  alias: "ccode",
  aliases: [],
  uiAlias: "ccode",
  display: {
    name: "CCode",
    color: "#7b6cf6",
    textIcon: "CC",
    website: "https://ccode.si",
    notice: {
      text: "CCode: coding-agent gateway, OpenAI- and Anthropic-compatible, one key for 27 models. Upstream gates free keys on the client name, so requests are sent with the CCode app User-Agent (override it per provider if CCode changes the tag).",
      apiKeyUrl: "https://app.ccode.si/keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  // One base address, both wire formats. OpenAI clients use /v1/chat/completions,
  // Anthropic clients use /v1/messages with x-api-key + anthropic-version.
  transport: {
    baseUrl: "https://api.ccode.si/v1/chat/completions",
    validateUrl: "https://api.ccode.si/v1/models",
    // Upstream free-tier gate is a client-name check: the API accepts a key from
    // any tool only when User-Agent starts with "CCode/<version>" (see
    // api.ccode.si 403 plan_required). Send the official app tag so a free key
    // works through 9router; user header overrides still win (base executor
    // applies providerOverrides.headers after these).
    headers: { "User-Agent": "CCode/1.12.2 (macOS; arm64)" },
  },
  transports: [
    { format: "openai", baseUrl: "https://api.ccode.si/v1/chat/completions", headers: { "User-Agent": "CCode/1.12.2 (macOS; arm64)" }, auth: { combined: true, header: "Authorization", scheme: "bearer" } },
    { format: "claude", baseUrl: "https://api.ccode.si/v1/messages", headers: { "User-Agent": "CCode/1.12.2 (macOS; arm64)" }, auth: { combined: true, header: "x-api-key", scheme: "raw", anthropicVersion: true } },
  ],
  // Seed list; every model answers in both formats, so no targetFormat needed.
  // /v1/models is key-scoped, so live ids come from the per-connection import.
  // Free plans expose the "-free" twins of every text model; listing them keeps
  // the picker from hiding a model the account can actually call.
  models: [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextLength: 1000000 },
    { id: "claude-fable-5-2", name: "Claude Fable 5.2", contextLength: 1000000 },
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextLength: 272000 },
    { id: "glm-5.4", name: "GLM 5.4", contextLength: 1000000 },
    { id: "glm-5.3", name: "GLM 5.3", contextLength: 1000000 },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", contextLength: 1000000 },
    { id: "qwen-4-max", name: "Qwen 4 Max", contextLength: 1000000 },
    { id: "qwen-3.8-max", name: "Qwen 3.8 Max", contextLength: 1000000 },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextLength: 1048576 },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 1048576 },
    { id: "glm-5.4-free", name: "GLM 5.4 (free)", contextLength: 1000000 },
    { id: "glm-5.3-free", name: "GLM 5.3 (free)", contextLength: 1000000 },
    { id: "glm-5.3-flash-free", name: "GLM 5.3 Flash (free)", contextLength: 1000000 },
    { id: "qwen-4-max-free", name: "Qwen 4 Max (free)", contextLength: 1000000 },
    { id: "qwen-3.8-max-free", name: "Qwen 3.8 Max (free)", contextLength: 1000000 },
    { id: "kimi-k3.1-pro-free", name: "Kimi K3.1 Pro (free)", contextLength: 1048576 },
    { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash (free)", contextLength: 1048576 },
  ],
  passthroughModels: true,
};
