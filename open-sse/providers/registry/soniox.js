const soniox = {
  id: "soniox",
  alias: "soniox",
  display: {
    name: "Soniox",
    icon: "mic",
    color: "#5B56E8",
    textIcon: "SX",
    website: "https://soniox.com",
    notice: { apiKeyUrl: "https://console.soniox.com" },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.soniox.com/v1",
    validateUrl: "https://api.soniox.com/v1/models",
  },
  models: [{ id: "stt-rt-v6", name: "Soniox Realtime v6", kind: "stt", params: ["language"] }],
  serviceKinds: ["stt"],
  sttConfig: {
    baseUrl: "wss://stt-rt.soniox.com/transcribe-websocket",
    format: "soniox-realtime",
    authType: "apikey",
    authHeader: "bearer",
  },
};

export default soniox;
