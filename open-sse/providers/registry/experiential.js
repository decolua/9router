export default {
  id: "experiential",
  priority: 55,
  hasFree: true,
  alias: "experiential",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "Experiential",
    icon: "psychology",
    color: "#6366F1",
    textIcon: "XL",
    website: "https://experientiallabs.ai",
    notice: {
      apiKeyUrl: "https://experientiallabs.ai/dashboard",
    },
  },
  transport: {
    baseUrl: "https://api.experientiallabs.ai/v1/chat/completions",
    validateUrl: "https://api.experientiallabs.ai/v1/models",
    modelsFetcher: { url: "https://api.experientiallabs.ai/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
