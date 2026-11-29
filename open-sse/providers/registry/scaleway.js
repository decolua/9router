export default {
  id: "scaleway",
  priority: 55,
  hasFree: true,
  alias: "scaleway",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "Scaleway Generative APIs",
    icon: "cloud",
    color: "#4F0599",
    textIcon: "SC",
    website: "https://www.scaleway.com/en/generative-apis/",
    notice: {
      apiKeyUrl: "https://console.scaleway.com/iam/api-keys",
    },
  },
  transport: {
    baseUrl: "https://api.scaleway.ai/v1/chat/completions",
    validateUrl: "https://api.scaleway.ai/v1/models",
    modelsFetcher: { url: "https://api.scaleway.ai/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
