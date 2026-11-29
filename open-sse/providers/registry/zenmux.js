export default {
  id: "zenmux",
  priority: 55,
  hasFree: true,
  alias: "zenmux",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "ZenMux",
    icon: "hub",
    color: "#7C3AED",
    textIcon: "ZM",
    website: "https://zenmux.ai",
    notice: {
      apiKeyUrl: "https://zenmux.ai/platform/api-keys",
    },
  },
  transport: {
    baseUrl: "https://zenmux.ai/api/v1/chat/completions",
    validateUrl: "https://zenmux.ai/api/v1/models",
    modelsFetcher: { url: "https://zenmux.ai/api/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
