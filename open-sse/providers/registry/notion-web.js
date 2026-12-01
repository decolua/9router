export default {
  id: "notionw",
  alias: "notionw",
  aliases: ["notionw", "notion-web", "notion-cookie"],
  uiAlias: "notionw",
  priority: 150,
  display: {
    name: "Notion AI Web",
    icon: "bolt",
    color: "#000000",
    textIcon: "NW",
    website: "https://www.notion.so",
    notice: {
      apiKeyUrl: "https://www.notion.so",
    },
  },
  category: "webCookie",
  authType: "cookie",
  authHint: "Paste cookie token_v2 dari notion.so (Buka notion.so -> F12 -> Application -> Storage -> Cookies -> cari 'token_v2')",
  transport: {
    baseUrl: "https://www.notion.so/api/v3",
    format: "openai",
    authType: "cookie",
    auth: { header: "Cookie", scheme: "raw" },
  },
  models: [
    { id: "claude-3-5-sonnet", name: "Claude 3.5 Sonnet (via Notion AI)" },
    { id: "gpt-4o", name: "GPT-4o (via Notion AI)" },
  ],
  passthroughModels: true,
};
