// Meta AI over WhatsApp - local bridge provider.
//
// There is no public Meta AI API: the assistant only answers inside WhatsApp,
// so /data/workspace/wa-metaai runs a whatsmeow (linked-device) client that
// exposes an OpenAI-compatible surface on loopback and forwards each prompt to
// the 867051314767696@bot account. Category "bridge" exists so local relays
// like this one get their own shelf instead of masquerading as an API-key
// provider (they hold no credential the user can paste).
//
// Requires the bridge to be running: it owns the WhatsApp session and is the
// only thing that can reach Meta AI.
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
    website: "https://www.whatsapp.com/",
  },
  category: "bridge",
  noAuth: true,
  authType: "none",
  serviceKinds: ["llm"],
  authHint: "Local bridge only - no key. Keep wa-metaai running on 127.0.0.1:20131.",
  transport: {
    // Loopback by design: the bridge holds a live WhatsApp session and must
    // never be exposed off-host. For a remote relay, edit this URL.
    baseUrl: "http://127.0.0.1:20131/v1",
    format: "openai",
    noAuth: true,
  },
  models: [
    {
      id: "meta-ai",
      name: "Meta AI",
      contextLength: 8192,
    },
  ],
  passthroughModels: true,
};
