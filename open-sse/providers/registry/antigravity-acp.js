// Antigravity ACP provider — official Antigravity CLI (`agy`) in Agent Client
// Protocol mode. Same transport family as devin-cli: spawns the locally
// installed CLI over stdio instead of calling a cloud endpoint.
// Auth: none (noAuth) — the subprocess uses credentials stored by `agy login`.
export default {
  id: "antigravity-acp",
  alias: "aacp",
  aliases: ["antigravity-cli"],
  uiAlias: "aacp",
  display: {
    name: "Antigravity ACP",
    icon: "smart_toy",
    color: "#4285F4",
    textIcon: "AGY",
    website: "https://antigravity.google/cli",
    notice: {
      signupUrl: "https://antigravity.google/cli",
      text: "Spawns the locally installed Antigravity CLI (`agy acp --sandbox`) and speaks Agent Client Protocol over stdio — no OAuth replay. Install the CLI and run `agy login` once.",
    },
  },
  category: "free",
  features: { usage: true, usageApikey: true },
  authType: "none",
  noAuth: true,
  authModes: ["none"],
  transport: {
    baseUrl: "antigravity://acp/stdio",
    format: "openai",
  },
  models: [
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
    { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
    { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
    { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
    { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
    { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
    { id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
    { id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
    { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
    { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
    { id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
    { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
    { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
    { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
    { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
    { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
    { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
  ],
};
