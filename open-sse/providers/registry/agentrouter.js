// AgentRouter (https://agentrouter.org) — unified gateway exposing both the
// OpenAI Chat Completions and the Anthropic Messages wire formats on one key.
//
// Two upstream traits shape this entry:
//  1. Endpoint split — Chat Completions lives under /v1/chat/completions and
//     Messages under /v1/messages, both on the same /v1 base. `transports`
//     therefore serves the client's own format without translation.
//  2. Client gating — the inference endpoints only answer requests whose
//     User-Agent identifies a supported coding agent; a bare Node UA is
//     rejected with 401 `unauthorized_client_error`. The forwardClientUserAgent
//     hook passes the calling client's real User-Agent through unchanged, so a
//     request driven by a supported agent stays recognisable end to end.
//     Validation and model discovery deliberately use the two endpoints that
//     are NOT gated, so the dashboard never depends on a client identity.
export default {
  id: "agentrouter",
  priority: 150,
  alias: "agentrouter",
  aliases: ["ar"],
  uiAlias: "agentrouter",
  display: {
    name: "AgentRouter",
    icon: "alt_route",
    color: "#6366F1",
    textIcon: "AR",
    website: "https://agentrouter.org",
    notice: {
      text: "Unified gateway (Claude / GPT / GLM / DeepSeek) on one key. Serves both Anthropic Messages and OpenAI Chat Completions. Inference requires a supported coding-agent client: 9Router forwards the calling client's User-Agent, so drive it from Claude Code, Cline, OpenCode, Codex, Roo/Kilo Code or similar.",
      apiKeyUrl: "https://agentrouter.org/console/token",
    },
  },
  category: "apikey",
  thinkingConfig: {
    options: ["auto", "none", "low", "medium", "high"],
    defaultMode: "auto",
  },
  transport: {
    // Chat Completions is the fallback surface: every AgentRouter model is
    // served on it, while only some are served on Messages. When a model's
    // supportedFormats rules out the client's own format, chatCore drops to this
    // transport and translates, so it must point at the wider endpoint.
    baseUrl: "https://agentrouter.org/v1/chat/completions",
    format: "openai",
    // Ungated by client identity and key-scoped: 200 for a live key, 401 for a
    // bad one. Lets Check/Test Connection judge the key without a client UA.
    validateUrl: "https://agentrouter.org/v1/dashboard/billing/subscription",
    auth: {
      combined: true,
      header: "Authorization",
      scheme: "bearer",
      hooks: ["forwardClientUserAgent"],
    },
  },
  // Multi-endpoint: pick the transport matching the client sourceFormat to skip
  // translation. Guarded per-model by `supportedFormats` (see chatCore) because
  // not every AgentRouter model is served on both wire formats.
  transports: [
    {
      format: "openai",
      baseUrl: "https://agentrouter.org/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer", hooks: ["forwardClientUserAgent"] },
    },
    {
      format: "claude",
      baseUrl: "https://agentrouter.org/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true, hooks: ["forwardClientUserAgent"] },
    },
  ],
  // Seed snapshot of the public catalogue; `supportedFormats` mirrors each
  // model's supported_endpoint_types. Live list comes from modelsFetcher and
  // any other id the account exposes still routes via passthroughModels.
  models: [
    { id: "claude-opus-4-8", name: "Claude Opus 4.8", supportedFormats: ["openai", "claude"] },
    { id: "claude-opus-5", name: "Claude Opus 5", supportedFormats: ["openai", "claude"] },
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", supportedFormats: ["openai"] },
    { id: "glm-5.3", name: "GLM 5.3", supportedFormats: ["openai", "claude"] },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", supportedFormats: ["openai", "claude"] },
  ],
  // /v1/models is client-gated; /api/pricing is the same catalogue, ungated.
  modelsFetcher: { url: "https://agentrouter.org/api/pricing", type: "agentrouter" },
  passthroughModels: true,
};
