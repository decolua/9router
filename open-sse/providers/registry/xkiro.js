export default {
  id: "xkiro",
  priority: 55,
  hasFree: true,
  alias: "xkiro",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "xKiro",
    icon: "terminal",
    color: "#EF4444",
    textIcon: "XK",
    website: "https://xkiro.com",
    notice: {
      apiKeyUrl: "https://xkiro.com/keys",
    },
  },
  transport: {
    baseUrl: "https://api.xkiro.com/v1/chat/completions",
    validateUrl: "https://api.xkiro.com/v1/models",
    modelsFetcher: { url: "https://api.xkiro.com/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
