const imagineModel = "grok-imagine-image-2.0";
const ttsModel = { id: "grok-tts", name: "Grok Text to Speech", kind: "tts" };

export default {
  id: "xai",
  priority: 280,
  alias: "xai",
  display: {
    name: "xAI (Grok)",
    icon: "auto_awesome",
    color: "#1DA1F2",
    textIcon: "XA",
    website: "https://x.ai",
    notice: {
      apiKeyUrl: "https://console.x.ai",
    },
  },
  category: "oauth",
  authModes: [
    "oauth",
    "apikey",
  ],
  hasOAuth: true,
  transport: {
    thinkingReplay: { protocol: "grok" },
    baseUrl: "https://api.x.ai/v1/chat/completions",
    validateUrl: "https://api.x.ai/v1/models",
    responsesUrl: "https://api.x.ai/v1/responses",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    refreshUrl: "https://auth.x.ai/oauth2/token",
  },
  models: [
    { id: "grok-4.7", name: "Grok 4.7" },
    { id: "grok-4.6", name: "Grok 4.6" },
    { id: "grok-4.5", name: "Grok 4.5" },
    { id: "grok-4", name: "Grok 4" },
    { id: "grok-4-fast-reasoning", name: "Grok 4 Fast Reasoning" },
    { id: "grok-code-fast-1", name: "Grok Code Fast" },
    { id: "grok-3", name: "Grok 3" },
    { id: imagineModel, name: "Grok Imagine Image 2.0", params: ["n", "response_format", "aspect_ratio", "resolution", "quality"], kind: "image" },
    { id: "grok-2-image-1212", name: "Grok 2 Image", params: ["n","response_format"], kind: "image" },
    { id: "grok-imagine-video", name: "Grok Imagine Video", params: ["duration","aspect_ratio","resolution"], kind: "video" },
    { id: "grok-voice-transcribe-2.0", name: "Grok Voice Transcribe 2.0", kind: "stt", params: ["language", "response_format", "timestamp_granularities", "format", "multichannel", "channels", "diarize", "keyterm", "filler_words", "vad_threshold", "redact", "show_redacted_text"] },
    ttsModel,
  ],
  serviceKinds: ["llm","imageToText","webSearch","image","video","stt","tts"],
  ttsConfig: {
    baseUrl: "https://api.x.ai/v1/tts",
    authType: "apikey",
    defaultModel: ttsModel.id,
    defaultVoice: "eve",
    models: [ttsModel],
  },
  sttConfig: {
    baseUrl: "https://api.x.ai/v1/stt",
    authType: "apikey",
    authHeader: "bearer",
    format: "xai-stt",
    defaultModel: "grok-voice-transcribe-2.0",
  },
  imageConfig: {
    baseUrl: "https://api.x.ai/v1/images/generations",
    bodyFields: ["model", "prompt", "n", "response_format"],
    imagineModel,
    aspectRatios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "21:9", "5:2"],
  },
  // Async video jobs (POST returns { request_id }, GET polls until done/failed).
  // Docs: https://docs.x.ai/developers/rest-api-reference/inference/videos
  videoConfig: { baseUrl: "https://api.x.ai/v1/videos" },
  searchViaChat: {
    defaultModel: "grok-4.20-reasoning",
    endpoint: "https://api.x.ai/v1/responses",
    pricingUrl: "https://x.ai/api#pricing",
  },
};
