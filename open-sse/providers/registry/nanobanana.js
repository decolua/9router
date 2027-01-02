export default {
  id: "nanobanana",
  priority: 80,
  hasFree: true,
  alias: "nanobanana",
  aliases: [
    "nb",
  ],
  uiAlias: "nb",
  display: {
    name: "NanoBanana API",
    icon: "extension",
    color: "#FFD700",
    textIcon: "🍌",
    website: "https://bananaapi.io",
    notice: {
      text: "Banana API (docs.bananaapi.io) for Nano Banana image generation. Async task API: generate then poll record-info.",
      apiKeyUrl: "https://bananaapi.io/api-key",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://api.bananaapi.io/v1/chat/completions",
    validateUrl: "https://api.bananaapi.io/api/v1/nanobanana/record-info?taskId=test",
  },
  models: [
    { id: "nanobanana-flash", name: "NanoBanana Flash", params: ["n","size"], kind: "image" },
    { id: "nanobanana-pro", name: "NanoBanana Pro", params: ["n","size"], kind: "image" },
  ],
  serviceKinds: ["image"],
  imageConfig: {
    baseUrl: "https://api.bananaapi.io/api/v1/nanobanana/generate",
    pollUrl: "https://api.bananaapi.io/api/v1/nanobanana/record-info",
  },
};
