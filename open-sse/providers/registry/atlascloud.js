export default {
  id: "atlascloud",
  priority: 55,
  hasFree: true,
  alias: "atlascloud",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "AtlasCloud",
    icon: "cloud",
    color: "#3B82F6",
    textIcon: "AC",
    website: "https://atlascloud.ai",
    notice: {
      apiKeyUrl: "https://atlascloud.ai/dashboard/api-keys",
    },
  },
  transport: {
    baseUrl: "https://api.atlascloud.ai/v1/chat/completions",
    validateUrl: "https://api.atlascloud.ai/v1/models",
    modelsFetcher: { url: "https://api.atlascloud.ai/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
