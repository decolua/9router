// Gemini Free — anonymous Gemini web chat (no cookie, no API key).
// Upstream is a public relay in front of gemini.google.com's BardFrontendService
// stream; the direct web endpoint 429s any datacenter IP, so the relay is primary.
export default {
  id: "gfree",
  alias: "gfree",
  aliases: ["gfree", "gemini-free", "gemini-anon"],
  uiAlias: "gfree",
  priority: 55,
  display: {
    name: "Gemini Free",
    icon: "auto_awesome",
    color: "#1C7DFF",
    textIcon: "GF",
    website: "https://gemini.google.com",
  },
  category: "free",
  authType: "none",
  noAuth: true,
  serviceKinds: ["chat"],
  transport: {
    baseUrl: "https://leovandyz.web.id/api/chat/stream",
    format: "openai",
    authType: "none",
    noAuth: true,
  },
  models: [
    { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro (Advanced Reasoning & Coding)" },
    { id: "gemini-3.1-flash", name: "Gemini 3.1 Flash (Fast Multimodal)" },
    { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash-Lite (Ultra Fast & Lightweight)" },
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro (Complex Analysis)" },
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash (Balanced Speed & Intelligence)" },
    { id: "gemini-2.0-flash-thinking", name: "Gemini 2.0 Flash Thinking (Step-by-Step Reasoning)" },
  ],
  passthroughModels: true,
};
