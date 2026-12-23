// OpenAI TTS — model format: "tts-model/voice"
import { Buffer } from "node:buffer";
import { PROVIDER_MEDIA } from "../../providers/index.js";
import { realtimeSpeech } from "./openaiRealtime.js";
import { REALTIME_SPEECH } from "../../config/openaiRealtimeSpeech.js";

const DEFAULT_TTS_MODEL = PROVIDER_MEDIA["openai"]?.ttsConfig?.defaultModel;

export default {
  async synthesize(text, model, credentials, format = "mp3", context = {}) {
    if (!credentials?.apiKey) throw new Error("No OpenAI API key configured");

    let ttsModel = DEFAULT_TTS_MODEL;
    let voice = context.options?.voice || "alloy";
    if (model && model.includes("/")) {
      const parts = model.split("/");
      if (parts.length !== 2) throw Object.assign(new Error("Invalid speech model"), { status: 400 });
      [ttsModel, voice] = parts;
    } else if (model === REALTIME_SPEECH.model || REALTIME_SPEECH.legacyModels.includes(model)) {
      ttsModel = model;
    } else if (model) {
      voice = model;
      if (!REALTIME_SPEECH.voices.includes(voice)) ttsModel = REALTIME_SPEECH.legacyModels[0];
    }

    if (ttsModel === REALTIME_SPEECH.model) {
      return realtimeSpeech({ text, voice, credentials, format, ...context });
    }

    const baseUrl = (credentials.baseUrl || "https://api.openai.com").replace(/\/+$/, "");
    const res = await fetch(`${baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${credentials.apiKey}` },
      body: JSON.stringify({ model: ttsModel, voice, input: text }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || `OpenAI TTS failed: ${res.status}`);
    }
    const buf = await res.arrayBuffer();
    return { base64: Buffer.from(buf).toString("base64"), format: "mp3" };
  },
};
