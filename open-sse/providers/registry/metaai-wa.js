// Meta AI over WhatsApp - local bridge provider.
//
// Meta AI has no public API: the assistant only answers inside WhatsApp, so the
// companion bridge in tools/whatsapp-meta-bridge runs a whatsmeow linked-device
// client that exposes an OpenAI-compatible surface on loopback and forwards each
// prompt to the Meta AI bot account. Category "bridge" exists so relays like
// this one get their own shelf instead of masquerading as an API-key provider:
// they hold no credential the user can paste, and every install links its own
// WhatsApp account to its own bridge instance.
//
// Nothing installation-specific is baked in: the bridge listens on
// 127.0.0.1:8788 by default and META_AI_BRIDGE_URL overrides that address at
// runtime (see tools/whatsapp-meta-bridge/README.md).
export default {
  id: "metaai-wa",
  priority: 90,
  alias: "metaai",
  uiAlias: "metaai",
  aliases: ["meta-ai", "metaai-whatsapp", "whatsapp-meta"],
  display: {
    name: "Meta AI (WhatsApp)",
    icon: "forum",
    color: "#0866FF",
    textIcon: "MA",
    website: "https://www.meta.ai/",
  },
  category: "bridge",
  noAuth: true,
  authType: "none",
  serviceKinds: ["llm"],
  authHint:
    "Local bridge only, no key to paste. Start the bridge, link your own WhatsApp under Linked devices, then keep it running on loopback.",
  transport: {
    // Loopback by design: the bridge holds a live WhatsApp session and must
    // never be exposed off-host. Set META_AI_BRIDGE_URL to move it.
    baseUrl: "http://127.0.0.1:8788/v1/chat/completions",
    format: "openai",
    noAuth: true,
  },
  models: [
    {
      id: "meta-ai",
      name: "Meta AI",
      contextLength: 16000,
      maxOutput: 2000,
      // The bridge folds tools into the prompt and parses the reply back into
      // real tool_calls, so function calling works end to end.
      capabilities: { tools: true },
    },
  ],
  passthroughModels: true,
};
