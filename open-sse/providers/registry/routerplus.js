export default {
  id: "routerplus",
  alias: "routerplus",
  uiAlias: "routerplus",
  display: {
    name: "RouterPlus",
    icon: "alt_route",
    color: "#F97316",
    textIcon: "RP",
    website: "https://routerplus.com",
    notice: {
      text: "OpenAI-compatible gateway for chat, image, video and decision models. Model ids are fetched live from the provider.",
      apiKeyUrl: "https://app.routerplus.com/console",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://api.routerplus.com/v1/chat/completions",
    validateUrl: "https://api.routerplus.com/v1/models",
    usage: {
      url: "https://api.routerplus.com/v1/usage/t3code",
    },
  },
  // Seed snapshot of chat/text models from the public catalog
  // (https://app.routerplus.com/api/models.json). The live catalogue is
  // fetched via modelsFetcher; any other id is accepted via passthroughModels.
  models: [
    { id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "gpt-4o-mini", name: "GPT-4o mini" },
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "google/gemini-3.6-flash", name: "Gemini 3.6 Flash" },
    { id: "moonshotai/kimi-k3", name: "Kimi K3" },
    { id: "z-ai/glm-5.3", name: "GLM 5.3" },
    { id: "x-ai/grok-4.6", name: "Grok 4.6" },
    { id: "qwen/qwen3.8-27b", name: "Qwen3.8 27B" },
    { id: "minimax/minimax-m3", name: "MiniMax M3" },
    { id: "mistral-large-4", name: "Mistral Large 4" },
    { id: "meta-llama/llama-3.3-70b-instruct", name: "Llama 3.3 70B Instruct" },
  ],
  modelsFetcher: { url: "https://api.routerplus.com/v1/models", type: "openai" },
  passthroughModels: true,
  features: {
    usage: true,
    usageApikey: true,
  },
};
