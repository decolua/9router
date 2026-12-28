import { CLAUDE_API_HEADERS } from "../shared.js";

// QwenCloud Token Plan — subscription keys (sk-sp-) on token-plan.maas.qwencloudapi.com.
// Pay-as-you-go QwenCloud keys (sk-) use the regional <region>.maas.qwencloudapi.com hosts
// and are rejected here (401 invalid_api_key).
export default {
  id: "qwencloud",
  priority: 118,
  alias: "qwencloud",
  aliases: [
    "qc",
    "qctp",
    "qwen-cloud",
  ],
  uiAlias: "qc",
  display: {
    name: "QwenCloud",
    icon: "cloud",
    color: "#8B3DFE",
    textIcon: "QC",
    website: "https://www.qwencloud.com",
    notice: {
      text: "Supports both QwenCloud Regional MaaS keys (sk-ws- / pay-as-you-go, incl. Image & Video) and Token Plan subscription keys (sk-sp-). Select the matching endpoint region below.",
      apiKeyUrl: "https://home.qwencloud.com/api-keys",
    },
  },
  category: "apikey",
  hasProviderSpecificData: true,
  regions: [
    { id: "ap-southeast-1", label: "Singapore MaaS (ap-southeast-1 — sk-ws- / Pay-As-You-Go)" },
    { id: "token-plan", label: "Token Plan (token-plan — sk-sp- Subscription)" },
    { id: "dashscope-intl", label: "DashScope Intl (dashscope-intl.aliyuncs.com)" },
  ],
  defaultRegion: "ap-southeast-1",
  authType: "apikey",
  authModes: [
    "apikey",
  ],
  transport: {
    baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/chat/completions",
    validateUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/models",
    quirks: { preserveCacheControl: true },
  },
  // Multi-endpoint: match the client's sourceFormat so no lossy translation runs.
  // All three lanes were probed with a plan key (chat, Anthropic messages, Responses).
  transports: [
    {
      format: "openai",
      baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://token-plan.maas.qwencloudapi.com/apps/anthropic/v1/messages",
      headers: { ...CLAUDE_API_HEADERS },
      auth: { combined: true, header: "x-api-key", scheme: "raw", anthropicVersion: true },
      thinkingFormat: "claude-adaptive",
    },
    {
      format: "openai-responses",
      baseUrl: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
  ],
  imageConfig: {
    baseUrl: "https://ap-southeast-1.maas.qwencloudapi.com/api/v1/services/aigc/multimodal-generation/generation",
  },
  videoConfig: {
    baseUrl: "https://ap-southeast-1.maas.qwencloudapi.com/api/v1",
  },
  serviceKinds: ["llm", "image", "video"],
  models: [
    { id: "auto", name: "Auto" },
    { id: "qwen4-max", name: "Qwen4 Max" },
    { id: "qwen4-max-preview", name: "Qwen4 Max Preview" },
    { id: "qwen3.8-max", name: "Qwen3.8 Max" },
    { id: "qwen3.8-flash", name: "Qwen3.8 Flash" },
    { id: "qwen3.7-max", name: "Qwen3.7 Max" },
    { id: "qwen3.7-plus", name: "Qwen3.7 Plus" },
    { id: "qwen3.6-flash", name: "Qwen3.6 Flash" },
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "glm-5.2", name: "GLM 5.2" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro 0813" },
    { id: "deepseek-v4-flash-0731", name: "DeepSeek V4 Flash 0731" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
    { id: "qwen-image-3.0", name: "Qwen Image 3.0", kind: "image" },
    { id: "z-image-turbo", name: "Z-Image Turbo", kind: "image" },
    { id: "wan2.7-image-pro", name: "Wan 2.7 Image Pro", kind: "image" },
    { id: "happyhorse-1.1-t2v", name: "HappyHorse 1.1 T2V", kind: "video" },
  ],
};
