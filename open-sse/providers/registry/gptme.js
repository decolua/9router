export default {
  id: "gptme",
  priority: 86,
  alias: "gptme",
  aliases: [
    "gm",
    "gpt-me",
    "gptme-web",
    "gpt6-me",
  ],
  uiAlias: "gptme",
  display: {
    name: "GPT.me (Luna / Terra, keyless)",
    icon: "bolt",
    color: "#0FA37F",
    textIcon: "GM",
    website: "https://gpt.me/chat",
    notice: {
      apiKeyUrl: "https://gpt.me/chat",
    },
  },
  category: "free",
  hasFree: true,
  // The web chat answers anonymous callers: no cookie, no bearer, no client
  // hash. POST /api/chat takes {model, role, messages} and streams OpenAI-style
  // SSE. The one gate is a per-egress-IP daily allowance (5 messages, +5 once
  // via ?unlock=1), so rotasi proxy per IP adalah satu-satunya cara menambah
  // kapasitas.
  noAuth: true,
  authType: "none",
  authModes: ["none"],
  transport: {
    baseUrl: "https://gpt.me/api/chat",
    format: "openai",
    headers: {
      Origin: "https://gpt.me",
      Referer: "https://gpt.me/chat",
    },
  },
  models: [
    { id: "gpt-6-luna", name: "GPT-6 Luna (1M ctx, images)", contextLength: 1050000 },
    { id: "gpt-6-1-terra", name: "GPT-6.1 Terra (1M ctx, thinking, images)", contextLength: 1050000 },
  ],
  passthroughModels: false,
};
