export default {
  id: "fluence",
  priority: 65,
  alias: "fluence",
  aliases: [
    "flc",
  ],
  uiAlias: "flc",
  display: {
    name: "Fluence",
    icon: "bolt",
    color: "#111111",
    textIcon: "FC",
    website: "https://inference.fluence.cloud",
    notice: {
      apiKeyUrl: "https://inference.fluence.cloud",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    // /v1/models is public, so the key check uses a one-token chat request instead.
    baseUrl: "https://api.fluence.cloud/v1/chat/completions",
  },
  models: [
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "z-ai/glm-5.3-flashx", name: "GLM 5.3 FlashX" },
    { id: "z-ai/glm-5.3-prime", name: "GLM 5.3 Prime" },
    { id: "qwen/qwen3.8-max", name: "Qwen3.8 Max" },
    { id: "openai/gpt-oss-120b", name: "gpt-oss 120B" },
  ],
};
