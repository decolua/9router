export default {
  id: "cheaperinference",
  priority: 55,
  hasFree: true,
  alias: "cheaperinference",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "CheaperInference",
    icon: "speed",
    color: "#10B981",
    textIcon: "CI",
    website: "https://cheaperinference.com",
    notice: {
      apiKeyUrl: "https://cheaperinference.com/dashboard",
    },
  },
  transport: {
    baseUrl: "https://api.cheaperinference.com/v1/chat/completions",
    validateUrl: "https://api.cheaperinference.com/v1/models",
    modelsFetcher: { url: "https://api.cheaperinference.com/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
