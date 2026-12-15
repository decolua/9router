// CodeBuddy CLI — API-key lane that sends the headers and body fields the
// official @tencent-ai/codebuddy-code CLI kernel (2.191.3) puts on chat requests
// (captured on loopback from the real kernel), next to the IDE-plugin identity
// used by codebuddy-intl. Same upstream and gateway.
export default {
  id: "codebuddy-cli",
  alias: "cbcli",
  uiAlias: "cbcli",
  hidden: false,
  priority: 91,
  display: {
    name: "CodeBuddy CLI",
    icon: "smart_toy",
    color: "#006EFF",
    website: "https://www.codebuddy.ai",
    notice: {
      signupUrl: "https://www.codebuddy.ai",
      text: "API-key mode only (CODEBUDDY_API_KEY). Unofficial client: Tencent may restrict accounts it flags (error 11140).",
    },
  },
  category: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://www.codebuddy.ai/v2/chat/completions",
    forceStream: true,
    thinkingFormat: "openai",
    // Static part of the headers captured from the real CLI kernel (2.191.3).
    headers: {
      "User-Agent": "CLI/2.191.3 CodeBuddy/2.191.3",
      "Accept": "application/json",
      "X-Product": "SaaS",
      "X-IDE-Type": "CLI",
      "X-IDE-Name": "CLI",
      "X-IDE-Version": "2.191.3",
      "X-Client-Version": "2.191.3",
      "X-Client-Product": "CodeBuddy",
      "X-Requested-With": "XMLHttpRequest",
      "X-Private-Data": "false",
      "X-Agent-Intent": "craft",
      "X-Agent-Type": "main",
      "X-Agent-Core": "agent-cli",
      "X-Agent-Purpose": "conversation",
      "X-Agent-Runtime": "other",
      "X-Feature-Module": "cli_local",
    },
    auth: {
      combined: true,
      header: "Authorization",
      scheme: "bearer",
      hooks: ["codebuddyCliHeaders"],
    },
  },
  // Gateway "cli" agent allowlist (workbuddy-cli-gateway catalog). Not live-tested.
  models: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
    { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash" },
    { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
    { id: "glm-5.3", name: "GLM-5.3" },
    { id: "glm-5.2", name: "GLM-5.2" },
    { id: "kimi-k3", name: "Kimi-K3" },
    { id: "deepseek-v4.1-flash-sg", name: "DeepSeek-V4.1-Flash-SG" },
  ],
};
