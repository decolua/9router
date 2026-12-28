export default {
  id: "inworld",
  alias: "inworld",
  display: {
    name: "Inworld",
    icon: "record_voice_over",
    color: "#FF6B6B",
    textIcon: "IW",
    website: "https://inworld.ai",
    notice: {
      text: "Free tier: 40 minutes/month TTS. Paid: TTS-1.5 Mini $0.01/min ($15/1M chars), TTS-1.5 Max $0.025/min ($30/1M chars). 270+ voices, 15 languages.",
      apiKeyUrl: "https://platform.inworld.ai/api-keys"
    }
  },
  category: "apikey",
  authType: "apikey",
  serviceKinds: ["tts", "stt"],
  models: [
    { id: "inworld-stt-1.5", name: "Inworld STT 1.5", kind: "stt", params: ["language", "response_format", "timestamp_granularities"] },
    { id: "inworld-stt-1", name: "Inworld STT 1", kind: "stt", params: ["language", "response_format", "timestamp_granularities"] },
  ],
  sttConfig: {
    baseUrl: "https://api.inworld.ai/stt/v1/transcribe",
    authType: "apikey",
    authHeader: "basic",
    format: "inworld-stt",
    defaultModel: "inworld-stt-1.5",
    maxRequestBytes: 16 * 1024 * 1024,
    timeoutMs: 120000,
  },
  ttsConfig: {
    baseUrl: "https://api.inworld.ai/tts/v1/voice",
    authType: "apikey",
    authHeader: "basic",
    format: "inworld",
    models: [
      {
        id: "inworld-tts-1.5-mini",
        name: "Inworld TTS 1.5 Mini ($0.01/min)"
      },
      {
        id: "inworld-tts-1.5-max",
        name: "Inworld TTS 1.5 Max ($0.025/min)"
      }
    ]
  }
};
