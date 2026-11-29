export default {
  id: "nararoute",
  priority: 55,
  hasFree: true,
  alias: "nararoute",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "NaraRoute",
    icon: "travel_explore",
    color: "#0EA5E9",
    textIcon: "NR",
    website: "https://bynara.id",
    notice: {
      apiKeyUrl: "https://router.bynara.id/keys",
    },
  },
  transport: {
    baseUrl: "https://router.bynara.id/v1/chat/completions",
    validateUrl: "https://router.bynara.id/v1/models",
    modelsFetcher: { url: "https://router.bynara.id/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
