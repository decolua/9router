import { CLAUDE_API_HEADERS } from "../shared.js";

export default {
  id: "glm",
  priority: 140,
  alias: "glm",
  aliases: ["zcode", "zai-coding", "glm-coding"],
  uiAlias: "glm",
  display: {
    name: "ZCode (Z.ai GLM)",
    icon: "code",
    color: "#2563EB",
    textIcon: "GL",
    website: "https://open.bigmodel.cn",
    notice: {
      apiKeyUrl: "https://zcode.z.ai",
      signupUrl: "https://zcode.z.ai",
      text: "Official ZCode harness by Z.ai for GLM-5.3 coding. Login via Z.ai / BigModel OAuth CLI polling flow or paste your GLM Coding Plan API key (from zcode.z.ai / api.z.ai). Supports OpenAI & Anthropic Claude protocol.",
    },
  },
  category: "oauth",
  // Dual-auth like kimi: paste an API key, or OAuth-login with the Z.ai
  // account to auto-mint a coding-plan key.
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  // OAuth = ZCode CLI polling flow (apps/zcode-cli cli-oauth.ts) - no PKCE, no
  // local callback: init mints a one-off poll token, the browser authorize_url
  // is server-generated, and poll/ready carries the tokens. The Z.AI OAuth
  // token is exchanged for a business JWT, then a long-lived coding-plan API
  // key (no refresh grant - re-login on expiry, same as the official CLI).
  oauth: {
    providerId: "zai",
    cliInitUrl: "https://zcode.z.ai/api/v1/oauth/cli/init",
    cliPollUrl: "https://zcode.z.ai/api/v1/oauth/cli/poll",
    businessLoginUrl: "https://api.z.ai/api/auth/z/login",
    apiBaseUrl: "https://api.z.ai",
    planApiKeyName: "zcode-api-key",
  },
  transport: {
    baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
    format: "claude",
    urlSuffix: "?beta=true",
    headers: { ...CLAUDE_API_HEADERS },
    auth: {
      combined: true,
      header: "x-api-key",
      scheme: "raw",
    },
    usage: {
      url: "https://api.z.ai/api/monitor/usage/quota/limit",
    },
  },
  // Multi-endpoint: pick the transport matching client sourceFormat to skip translation.
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.z.ai/api/coding/paas/v4/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
      urlSuffix: "?beta=true",
      headers: { ...CLAUDE_API_HEADERS },
      auth: { combined: true, header: "x-api-key", scheme: "raw" },
    },
  ],
  models: [
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash (Vision)" },
    { id: "glm-5.2", name: "GLM 5.2" },
    { id: "glm-5.1", name: "GLM 5.1" },
    { id: "glm-5-turbo", name: "GLM 5 Turbo" },
    { id: "glm-5", name: "GLM 5" },
    { id: "glm-4.7", name: "GLM 4.7" },
    { id: "glm-4.6v", name: "GLM 4.6V (Vision)" },
    { id: "glm-4.5-flash", name: "GLM-4.5-Flash" },
    { id: "glm-4.6v-flash", name: "GLM-4.6V-Flash" },
    { id: "glm-4.5", name: "GLM-4.5" },
    { id: "glm-4.6", name: "GLM-4.6" },
    { id: "glm-4.7-flash", name: "GLM-4.7-Flash" },
    { id: "glm-5v-turbo", name: "GLM-5V-Turbo" },
    { id: "glm-4.5v", name: "GLM-4.5V" },
    { id: "glm-5.3-flashx", name: "GLM-5.3-FlashX" },
    { id: "glm-4-32b-0414-128k", name: "GLM-4-32B-0414-128K" },
    { id: "glm-5.3-flashx-legal", name: "GLM-5.3-FlashX-Legal" },
    { id: "glm-4.7-flashx", name: "GLM-4.7-FlashX" },
    { id: "glm-4.5-air", name: "GLM-4.5-Air" },
  ],
  serviceKinds: ["llm", "webSearch"],
  // Coding plan bundles web search on the same API key as chat.
  searchConfig: {
    baseUrl: "https://api.z.ai/api/mcp/web_search_prime/mcp",
    method: "POST",
    authType: "apikey",
    authHeader: "bearer",
    costPerQuery: 0,
    searchTypes: ["web"],
    defaultMaxResults: 5,
    maxMaxResults: 50,
    timeoutMs: 10000,
    cacheTTLMs: 300000,
  },
  features: {
    usage: true,
    usageApikey: true,
  },
};
