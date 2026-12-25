export default {
  id: "veoaifreeweb",
  alias: "veoaifreeweb",
  aliases: ["veoaifreeweb", "veo-free", "veoaifree-web"],
  uiAlias: "veoaifreeweb",
  priority: 160,
  display: {
    name: "Veo AI Free Web",
    icon: "movie",
    color: "#EA4335",
    textIcon: "VF",
    website: "https://veoaifree.com",

    notice: {
      signupUrl: "https://veoaifree.com",
      apiKeyUrl: "https://veoaifree.com",
    },
  },
  category: "apikey",
  authType: "none",
  authHint: "No credentials needed, veoaifree.com free tier (about 6 requests/hour per IP)",
  transport: null,
  serviceKinds: ["image", "video"],
  videoConfig: { executorDriven: true },
  models: [
    { id: "veo", name: "VEO 3.1 (Free)", params: ["seconds", "size"], kind: "video" },
    { id: "seedance", name: "Seedance (Free)", params: ["seconds", "size"], kind: "video" },
    { id: "nano-banana", name: "Nano Banana (Free)", params: ["n", "size"], kind: "image" },
  ],
};
