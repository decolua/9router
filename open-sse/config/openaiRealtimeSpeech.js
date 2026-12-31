import { TTS_MODELS_CONFIG } from "./ttsModels.js";

const model = "gpt-realtime-2.1-mini";
export const REALTIME_SPEECH = {
  model,
  url: "wss://api.openai.com/v1/realtime?model=" + model,
  voices: TTS_MODELS_CONFIG.openai.voices[model].map(v => v.id),
  legacyModels: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"],
  timeoutMs: 120000,
  rate: 24000,
  maxBytes: 16 * 1024 * 1024,
};
