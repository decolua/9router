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
      text: "CCode: coding-agent gateway, OpenAI- and Anthropic-compatible, one key for 27 models. Paid plans only for outside tools; Free-plan keys answer 403 plan_required.",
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
  },
  transports: [
    { format: "openai", baseUrl: "https://api.ccode.si/v1/chat/completions", auth: { combined: true, header: "Authorization", scheme: "bearer" } },
    { format: "claude", baseUrl: "https://api.ccode.si/v1/messages", auth: { combined: true, header: "x-api-key", scheme: "raw", anthropicVersion: true } },
  ],
  // Seed list; every model answers in both formats, so no targetFormat needed.
  // /v1/models is key-scoped, so live ids come from the per-connection import.
  models: [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextLength: 1000000 },
    { id: "claude-fable-5-2", name: "Claude Fable 5.2", contextLength: 1000000 },
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextLength: 272000 },
    { id: "glm-5.3", name: "GLM 5.3", contextLength: 1000000 },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextLength: 1048576 },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 1048576 },
  ],
  passthroughModels: true,
};
