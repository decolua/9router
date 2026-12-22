const ttsModel = { id: "voxtral-mini-tts-3-0", name: "Voxtral TTS 3", kind: "tts" };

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
    { id: "voxtral-mini-transcribe-3-0", name: "Voxtral Mini Transcribe 3", kind: "stt", params: ["language", "prompt", "response_format", "temperature", "diarize", "context_bias", "timestamp_granularities"] },
    { id: "voxtral-small-transcribe-3-0", name: "Voxtral Small Transcribe 3", kind: "stt", params: ["language", "prompt", "response_format", "temperature", "diarize", "context_bias", "timestamp_granularities"] },
    ttsModel,
  ],
  serviceKinds: ["llm","imageToText","embedding","stt","tts"],
  embeddingConfig: { baseUrl: "https://api.mistral.ai/v1/embeddings", authType: "apikey", authHeader: "bearer" },
  sttConfig: {
    baseUrl: "https://api.mistral.ai/v1/audio/transcriptions",
    authType: "apikey",
    authHeader: "bearer",
    format: "mistral-stt",
    defaultModel: "voxtral-mini-transcribe-3-0",
  },
  ttsConfig: {
    baseUrl: "https://api.mistral.ai/v1/audio/speech",
    defaultModel: ttsModel.id,
    defaultVoice: "gb_jane_neutral",
    authType: "apikey",
    models: [ttsModel],
  },
  ocrConfig: {
    baseUrl: "https://api.mistral.ai/v1/ocr",
    defaultModel: "mistral-ocr-latest",
    models: ["mistral-ocr-latest", "mistral-ocr-4-1", "mistral-ocr-2512"],
  },
};
