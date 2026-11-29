export default {
  id: "wandb",
  priority: 55,
  hasFree: true,
  alias: "wandb",
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  display: {
    name: "W&B Inference",
    icon: "auto_awesome",
    color: "#FFBE00",
    textIcon: "WB",
    website: "https://wandb.ai/inference",
    notice: {
      apiKeyUrl: "https://wandb.ai/authorize",
    },
  },
  transport: {
    baseUrl: "https://api.inference.wandb.ai/v1/chat/completions",
    validateUrl: "https://api.inference.wandb.ai/v1/models",
    modelsFetcher: { url: "https://api.inference.wandb.ai/v1/models", type: "openai" },
  },
  passthroughModels: true,
};
