export default {
  id: "llmkiwi",
  priority: 120,
  alias: "llmkiwi",
  aliases: [
    "llm-kiwi",
  ],
  uiAlias: "llmkiwi",
  display: {
    name: "LLM.kiwi",
    icon: "code",
    color: "#7CB342",
    textIcon: "LK",
    website: "https://llm.kiwi",
    notice: {
      text: "Free OpenAI-compatible API with an instant key and no credit card. Coding-focused catalogue plus an \"auto\" router model that picks a backend for you.",
      apiKeyUrl: "https://llm.kiwi",
    },
  },
  category: "freeTier",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.llm.kiwi/v1/chat/completions",
    validateUrl: "https://api.llm.kiwi/v1/models",
  },
  // Seeds are the five ids from the live public catalogue
  // (GET https://api.llm.kiwi/v1/models, no auth, verified 2026-12-05).
  // The vendor docs (https://docs.llm.kiwi/models.md) publish no context
  // lengths and defer to /v1/models, which returns none either, so the
  // seeds omit contextLength. The docs' "hrllm" id is not in the live
  // list; passthroughModels covers it and any other id the account has.
  models: [
    { id: "auto", name: "Auto" },
    { id: "nemotron-3-ultra", name: "Nemotron 3 Ultra" },
    { id: "nemotron-3-super", name: "Nemotron 3 Super" },
    { id: "minimax-m3", name: "MiniMax M3" },
    { id: "minimax-m2.5", name: "MiniMax M2.5" },
  ],
  passthroughModels: true,
};
