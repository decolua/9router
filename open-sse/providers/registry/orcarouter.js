export default {
  id: "orcarouter",
  priority: 55,
  hasFree: true,
  alias: "orcarouter",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "OrcaRouter",
    icon: "hub",
    color: "#F59E0B",
    textIcon: "OR",
    website: "https://orcarouter.ai",
    notice: {
      apiKeyUrl: "https://api.orcarouter.ai/keys",
    },
  },
  transport: {
    baseUrl: "https://api.orcarouter.ai/v1/chat/completions",
    validateUrl: "https://api.orcarouter.ai/v1/models",
    modelsFetcher: { url: "https://api.orcarouter.ai/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
