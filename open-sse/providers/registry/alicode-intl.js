export default {
  id: "alicode-intl",
  priority: 10,
  alias: "alicode-intl",
  display: {
    name: "Alibaba Coding",
    icon: "cloud",
    color: "#FF6A00",
    textIcon: "ALi",
    website: "https://www.alibabacloud.com/product/coding",
    notice: {
      apiKeyUrl: "https://www.alibabacloud.com/product/coding",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions",
    headers: {},
    quirks: { preserveCacheControl: true },
  },
  // Coding Plan serves Chat and Messages, not Responses:
  // https://www.alibabacloud.com/help/en/model-studio/claude-code-coding-plan
  transports: [
    {
      format: "claude",
      baseUrl: "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true },
      thinkingFormat: "claude-budget",
    },
  ],
  models: [
    { id: "qwen3.5-plus", name: "Qwen3.5 Plus" },
    { id: "qwen3.7-plus", name: "Qwen3.7 Plus" },
    { id: "qwen3.6-plus", name: "Qwen3.6 Plus" },
    { id: "kimi-k2.5", name: "Kimi K2.5" },
    { id: "glm-5", name: "GLM 5" },
    { id: "MiniMax-M2.5", name: "MiniMax M2.5" },
    { id: "qwen3-coder-next", name: "Qwen3 Coder Next" },
    { id: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
    { id: "glm-4.7", name: "GLM 4.7" },
  ],
};
