export default {
  id: "opper",
  priority: 55,
  hasFree: true,
  alias: "opper",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "Opper",
    icon: "auto_awesome",
    color: "#F97316",
    textIcon: "OP",
    website: "https://opper.ai",
    notice: {
      apiKeyUrl: "https://opper.ai/settings/api-keys",
    },
  },
  transport: {
    baseUrl: "https://api.opper.ai/v3/compat/chat/completions",
    validateUrl: "https://api.opper.ai/v3/compat/models",
    modelsFetcher: { url: "https://api.opper.ai/v3/compat/models", type: "openai" },
  },
  passthroughModels: true,
};
