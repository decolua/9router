export default {
  id: "lightning",
  priority: 55,
  hasFree: true,
  alias: "lightning",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "Lightning AI",
    icon: "bolt",
    color: "#792EE5",
    textIcon: "LA",
    website: "https://lightning.ai",
    notice: {
      apiKeyUrl: "https://lightning.ai/settings/keys",
    },
  },
  transport: {
    baseUrl: "https://lightning.ai/api/v1/chat/completions",
    validateUrl: "https://lightning.ai/api/v1/models",
    modelsFetcher: { url: "https://lightning.ai/api/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
