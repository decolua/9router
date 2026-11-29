export default {
  id: "deepinfra",
  priority: 55,
  hasFree: true,
  alias: "deepinfra",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "DeepInfra",
    icon: "cloud",
    color: "#2563EB",
    textIcon: "DI",
    website: "https://deepinfra.com",
    notice: {
      apiKeyUrl: "https://deepinfra.com/dash/api_keys",
    },
  },
  transport: {
    baseUrl: "https://api.deepinfra.com/v1/openai/chat/completions",
    validateUrl: "https://api.deepinfra.com/v1/openai/models",
    modelsFetcher: { url: "https://api.deepinfra.com/v1/openai/models", type: "openai" },
  },
  passthroughModels: true,
};
