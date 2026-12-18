// API and model catalogue: https://docs.deploy.com/quickstart
export default {
  id: "deploy",
  alias: "deploy",
  display: {
    name: "Deploy",
    icon: "cloud",
    color: "#2563EB",
    textIcon: "DP",
    website: "https://deploy.com",
    notice: {
      text: "Use your Deploy Secret Key (not the Access Key ID). Connection validation sends a one-token chat request and may consume credits.",
      apiKeyUrl: "https://portal.deploy.com/?api_keys=1",
    },
  },
  category: "apikey",
  authType: "apikey",
  thinkingConfig: {
    options: ["auto", "none", "low", "high", "max"],
    defaultMode: "auto",
  },
  transport: {
    baseUrl: "https://api.deploy.com/api/v1/chat/completions",
    // Deploy takes OpenAI reasoning_effort, not first-party DeepSeek/Z.ai thinking objects.
    thinkingFormat: "deploy",
  },
  models: [
    { id: "deepseek-ai/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", params: ["top_k", "max_thinking_tokens", "cache_preference"] },
    { id: "deepseek-ai/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", params: ["top_k", "max_thinking_tokens", "cache_preference"] },
    { id: "zai-org/glm-5.3-flash", name: "GLM 5.3 Flash", params: ["top_k"] },
  ],
  modelsFetcher: { url: "https://api.deploy.com/api/v1/models", type: "openai" },
};
