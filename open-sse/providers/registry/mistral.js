export default {
  id: "mistral",
  priority: 80,
  alias: "mistral",
  display: {
    name: "Mistral",
    icon: "air",
    color: "#FF7000",
    textIcon: "MI",
    website: "https://mistral.ai",
    notice: {
      apiKeyUrl: "https://console.mistral.ai/api-keys",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://api.mistral.ai/v1/chat/completions",
    validateUrl: "https://api.mistral.ai/v1/models",
    quirks: {
      dropClientMetadata: true,
    },
  },
  models: [
    { id: "mistral-large-latest", name: "Mistral Large 4" },
    { id: "mistral-5-nano", name: "Mistral 5 Nano (Preview)" },
    { id: "mistral-5-flash", name: "Mistral 5 Flash (Preview)" },
    { id: "zai-glm-5-4", name: "GLM 5.4" },
    { id: "codestral-latest", name: "Codestral" },
    { id: "mistral-medium-latest", name: "Mistral Medium 3" },
    { id: "mistral-embed", name: "Mistral Embed", kind: "embedding" },
    // Voxtral 3.1 family — Public Preview since 21 Dec 2026. The transcribe
    // models speak the OpenAI-compatible /v1/audio/transcriptions surface
    // (bearer auth, multipart file upload); voxtral-mini-tts-3-1 speaks
    // /v1/audio/speech. Only the registry entries are new — the STT/TTS
    // handlers already dispatch OpenAI-compatible audio requests.
    { id: "voxtral-mini-transcribe-3-1", name: "Voxtral Mini Transcribe 3.1", params: ["language","response_format","temperature","prompt"], kind: "stt" },
    { id: "voxtral-small-transcribe-3-1", name: "Voxtral Small Transcribe 3.1", params: ["language","response_format","temperature","prompt"], kind: "stt" },
    { id: "voxtral-mini-transcribe-realtime-3-1", name: "Voxtral Mini Transcribe Realtime 3.1", kind: "stt" },
    { id: "voxtral-mini-tts-3-1", name: "Voxtral Mini TTS 3.1", kind: "tts" },
  ],
  serviceKinds: ["llm","imageToText","embedding","stt","tts"],
  sttConfig: {
    baseUrl: "https://api.mistral.ai/v1/audio/transcriptions",
    authType: "apikey",
    authHeader: "bearer",
    format: "openai",
  },
  ttsConfig: {
    baseUrl: "https://api.mistral.ai/v1/audio/speech",
    authType: "apikey",
    authHeader: "bearer",
    format: "openai",
    defaultModel: "voxtral-mini-tts-3-1",
  },
  embeddingConfig: { baseUrl: "https://api.mistral.ai/v1/embeddings", authType: "apikey", authHeader: "bearer" },
};
