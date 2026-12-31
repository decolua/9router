export default {
  id: "upstage",
  alias: "upstage",
  priority: 80,
  category: "apikey",
  display: {
    name: "Upstage",
    icon: "wb_sunny",
    color: "#5941E5",
    textIcon: "UP",
    website: "https://www.upstage.ai",
    notice: { apiKeyUrl: "https://console.upstage.ai/api-keys" },
  },
  transport: {
    baseUrl: "https://api.upstage.ai/v1/chat/completions",
    quirks: { dropClientMetadata: true },
  },
  // https://console.upstage.ai/api/chat — contributor mode requires separate data-sharing consent.
  models: [
    { id: "solar-mini-4-5", name: "Solar Mini 4.5" },
    { id: "solar-pro-4", name: "Solar Pro 4" },
  ],
};
