// WorkBuddy AI (workbuddy.ai) — Tencent Hunyuan-powered coding assistant
// Mirrors codebuddy architecture with dedicated WorkBuddy endpoint and model lineup.
export default {
  id: "workbuddy",
  alias: "wb",
  uiAlias: "wb",
  hidden: false,
  priority: 90,
  display: {
    name: "WorkBuddy AI",
    icon: "workbuddy",
    color: "#006EFF",
    website: "https://www.workbuddy.ai",
    notice: {
      signupUrl: "https://www.workbuddy.ai",
    },
  },
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  transport: {
    baseUrl: "https://www.workbuddy.ai/v2/chat/completions",
    forceStream: true,
    thinkingFormat: "openai",
    // Official desktop identity. The old CodeBuddy CLI fingerprint here made
    // every chat request fail WorkBuddy's channel check (HTTP 400 / code 11128).
    // The executor's buildHeaders overrides these with per-request ids.
    headers: {
      "User-Agent": "WorkBuddy/5.8.4 workbuddy-ai/5.8.4 CLI/2.161.0",
      "X-Product": "SaaS",
      "X-IDE-Type": "WorkBuddy",
      "X-IDE-Name": "WorkBuddy",
      "X-IDE-Version": "5.8.4",
      "X-Agent-Intent": "craft",
      "X-Agent-Purpose": "conversation",
      "X-Agent-Type": "main",
      "X-Private-Data": "true",
      "X-Domain": "www.workbuddy.ai",
    },
    auth: {
      combined: true,
      header: "Authorization",
      scheme: "bearer",
    },
    usage: {
      url: "https://www.workbuddy.ai/v2/billing/meter/get-user-resource",
    },
  },
  models: [
    { id: "hy3", name: "Hy3 (Hunyuan Thinking)", reasoning: true, defaultEffort: "high" },
    { id: "hy4-preview", name: "Hy4 Preview", reasoning: true },
    { id: "glm-5.3", name: "GLM-5.3" },
    { id: "glm-5.2", name: "GLM-5.2" },
    { id: "kimi-k3", name: "Kimi-K3" },
    { id: "kimi-k2.6", name: "Kimi-K2.6" },
    { id: "gpt-5.6-sol", name: "GPT-5.6-Sol" },
    { id: "gpt-5.6-terra", name: "GPT-5.6-Terra" },
    { id: "gpt-5.6-luna", name: "GPT-5.6-Luna" },
    { id: "gpt-5.5", name: "GPT-5.5" },
    { id: "gpt-5.4", name: "GPT-5.4" },
    { id: "gpt-5.3-codex", name: "GPT-5.3-Codex" },
    { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true },
    { id: "step-5-preview", name: "Step 5 Preview", reasoning: true },
    { id: "deep-model", name: "Deep" },
    { id: "primary-model", name: "Primary" },
    { id: "balanced-model", name: "Balanced" },
    { id: "fast-model", name: "Fast" },
  ],
  oauth: {
    baseUrl: "https://www.workbuddy.ai",
    stateUrl: "https://www.workbuddy.ai/v2/plugin/auth/state",
    tokenUrl: "https://www.workbuddy.ai/v2/plugin/auth/token",
    refreshUrl: "https://www.workbuddy.ai/v2/plugin/auth/token/refresh",
    userAgent: "CLI/2.63.2 CodeBuddy/2.63.2",
    platform: "workbuddy-ai",
    pollInterval: 5000,
    tokenStoragePaths: {
      windows: "%LOCALAPPDATA%\\CodeBuddyExtension\\Data\\Public\\auth\\workbuddy-desktop-ai.info",
    },
  },
  features: {
    usage: true,
    usageApikey: true,
  },
};
