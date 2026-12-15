// Meta AI (WhatsApp) — free Llama assistant reached over WhatsApp through the
// wa-metaai sidecar (whatsmeow, native bot-JID support). Connection = pairing
// the user's WhatsApp account as a linked device (QR or phone code) via the
// floating modal; no API key involved. Single virtual model "meta-ai".
// The sidecar binary is managed at runtime by src/lib/wameta/sidecar.js and is
// NOT shipped in the repo (set WAMETAI_BIN or install to <dataDir>/bin).
export default {
  id: "wameta",
  alias: "wameta",
  aliases: ["wameta", "wm", "meta", "meta-ai-wa"],
  uiAlias: "wameta",
  priority: 60,
  hasFree: true,
  category: "device",
  display: {
    name: "Meta AI (WhatsApp)",
    icon: "chat",
    color: "#0695FF",
    textIcon: "AI",
    website: "https://www.meta.ai",
    notice: {
      text: "Meta AI reached over WhatsApp through a linked device. Pairing is unofficial (Baileys/whatsmeow-style) — use a spare number; the linked account can be banned by WhatsApp. Replies arrive as chat messages, so expect seconds of latency and no parallel requests.",
    },
  },
  models: [
    { id: "auto", name: "Meta AI Chat (WhatsApp)", contextLength: 16000 },
  ],
  passthroughModels: false,
};
