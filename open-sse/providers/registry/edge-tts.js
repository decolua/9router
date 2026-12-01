export default {
  id: "edgetts",
  alias: "edgetts",
  aliases: ["edgetts", "edge-tts"],
  uiAlias: "edgetts",
  display: {
    name: "Edge TTS",
    icon: "record_voice_over",
    color: "#0078D4",
    textIcon: "ET"
  },
  category: "freeTier",
  authType: "none",
  serviceKinds: [
    "tts"
  ],
  mediaPriority: 5,
  noAuth: true,
  ttsConfig: {
    baseUrl: "edgetts",
    authType: "none",
    authHeader: "none",
    format: "edgetts",
    models: []
  }
};
