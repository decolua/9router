export default {
  id: "localdevice",
  alias: "localdevice",
  aliases: ["localdevice", "local-device"],
  uiAlias: "localdevice",
  display: {
    name: "Local Device",
    icon: "speaker",
    color: "#64748B",
    textIcon: "LD"
  },
  category: "freeTier",
  authType: "none",
  serviceKinds: [
    "tts"
  ],
  mediaPriority: 5,
  noAuth: true,
  ttsConfig: {
    baseUrl: "localdevice",
    authType: "none",
    authHeader: "none",
    format: "localdevice",
    models: []
  }
};
