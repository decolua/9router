// Kilo Free — anonymous access to Kilo Gateway's free models (no signup, no
// API key), following the OmniRoute issue #4019 request. Verified live: the
// gateway answers unauthenticated chat completions (auto-routed to a :free
// model) and exposes /api/gateway/models publicly. Paid models still need a
// key — use the `kgw` provider for that.
export default {
  id: "kfree",
  alias: "kfree",
  aliases: ["kfree", "kilo-free"],
  uiAlias: "kfree",
  priority: 60,
  hasFree: true,
  display: {
    name: "Kilo Free",
    icon: "bolt",
    color: "#8B5CF6",
    textIcon: "KF",
    website: "https://kilo.ai",
    notice: {
      text: "Anonymous access to Kilo Gateway's free models — no signup, no API key. Rate limits are upstream's; for paid models or higher limits use the Kilo Gateway provider with your key.",
    },
  },
  category: "free",
  noAuth: true,
  transport: {
    baseUrl: "https://api.kilo.ai/api/gateway/chat/completions",
    noAuth: true,
  },
  models: [
    { id: "kilo-auto/free", name: "Kilo Auto (Free)" },
    { id: "kilo-auto/efficient", name: "Kilo Auto Efficient" },
    { id: "kilo-auto/balanced", name: "Kilo Auto Balanced" },
    { id: "kilo-auto/frontier", name: "Kilo Auto Frontier" },
    { id: "kilo-auto/small", name: "Kilo Auto Small" },
    { id: "meta/muse-ember-1.1:free", name: "Muse Ember 1.1 (Free)" },
    { id: "nvidia/nemotron-3-ultra-550b-a55b:free", name: "Nemotron 3 Ultra 550B (Free)", contextLength: 1000000 },
    { id: "nvidia/nemotron-3.5-super-vl:free", name: "Nemotron 3.5 Super VL (Free)" },
    { id: "nvidia/nemotron-3.5-lightning:free", name: "Nemotron 3.5 Lightning (Free)" },
    { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", name: "Nemotron 3 Nano Omni 30B (Free)" },
    { id: "z-ai/glm-5.3:free", name: "GLM 5.3 (Free)" },
    { id: "recursive/flint-v1.1:free", name: "Flint v1.1 (Free)" },
    { id: "scaledown/toolcall:free", name: "ToolCall (Free)" },
    { id: "openrouter/free", name: "OpenRouter Free Router" },
  ],
  modelsFetcher: { url: "https://api.kilo.ai/api/gateway/models", type: "kilo-free" },
  passthroughModels: true,
};
