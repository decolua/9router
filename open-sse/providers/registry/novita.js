export default {
  id: "novita",
  priority: 55,
  hasFree: true,
  alias: "novita",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "Novita AI",
    icon: "memory",
    color: "#00C58E",
    textIcon: "NV",
    website: "https://novita.ai",
    notice: {
      apiKeyUrl: "https://novita.ai/settings/key-management",
    },
  },
  transport: {
    baseUrl: "https://api.novita.ai/openai/v1/chat/completions",
    validateUrl: "https://api.novita.ai/openai/v1/models",
    modelsFetcher: { url: "https://api.novita.ai/openai/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
