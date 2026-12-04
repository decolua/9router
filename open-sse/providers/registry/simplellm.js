export default {
  id: "simplellm",
  priority: 120,
  alias: "simplellm",
  aliases: [
    "simple-llm",
  ],
  uiAlias: "simplellm",
  display: {
    name: "SimpleLLM",
    icon: "bolt",
    color: "#2563EB",
    textIcon: "SL",
    website: "https://simplellm.eu",
    notice: {
      text: "OpenAI-compatible inference hosted only in EU data centres (GDPR), by Stage One Solutions (Germany). Two zero-price free-tier models; the paid catalogue is billed per token in SimpleCredits.",
      apiKeyUrl: "https://simplellm.eu/docs/",
    },
  },
  category: "freeTier",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.simplellm.eu/v1/chat/completions",
    validateUrl: "https://api.simplellm.eu/v1/models",
  },
  // Seeds are the vendor's two free-tier aliases — the exact callable ids
  // documented at https://simplellm.eu/docs/models.md (the "free-" prefix is
  // part of the id). The full catalogue is larger, priced per token, and
  // /v1/models requires a key, so passthroughModels accepts any id the
  // account actually has.
  models: [
    { id: "free-gemma-4-E4B", name: "Gemma E4B Free", contextLength: 50000 },
    { id: "free-Llama-3.1-8B-Instruct", name: "Llama 3.1 8B Free", contextLength: 131072 },
  ],
  passthroughModels: true,
};
