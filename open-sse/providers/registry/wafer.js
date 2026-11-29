export default {
  id: "wafer",
  priority: 55,
  hasFree: true,
  alias: "wafer",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "Wafer",
    icon: "bolt",
    color: "#00C2A8",
    textIcon: "WF",
    website: "https://wafer.ai",
    notice: {
      apiKeyUrl: "https://pass.wafer.ai/keys",
    },
  },
  transport: {
    baseUrl: "https://pass.wafer.ai/v1/chat/completions",
    validateUrl: "https://pass.wafer.ai/v1/models",
    modelsFetcher: { url: "https://pass.wafer.ai/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
