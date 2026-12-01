export default {
  id: "googletts",
  alias: "googletts",
  aliases: ["googletts", "google-tts"],
  uiAlias: "googletts",
  display: {
    name: "Google TTS",
    icon: "record_voice_over",
    color: "#4285F4",
    textIcon: "GT"
  },
  category: "freeTier",
  authType: "none",
  serviceKinds: [
    "tts"
  ],
  mediaPriority: 5,
  noAuth: true,
  ttsConfig: {
    baseUrl: "googletts",
    authType: "none",
    authHeader: "none",
    format: "googletts",
    models: []
  }
};
