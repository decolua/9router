import { TTS_MODELS_CONFIG } from "../../config/ttsModels.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";
import { parseModelVoice, responseToBase64 } from "./_base.js";

const { baseUrl, defaultModel, headers } = PROVIDER_MEDIA.openrouter.ttsConfig;
const { voices } = TTS_MODELS_CONFIG.openrouter;

export default {
  async synthesize(text, model, credentials, responseFormat, { options = {} } = {}) {
    if (!credentials?.apiKey) throw new Error("No OpenRouter API key configured");

    // OpenRouter model IDs already contain a slash: vendor/model[/voice].
    const [vendor, slug] = model?.split("/", 2) || [];
    const namespacedModel = vendor && slug ? `${vendor}/${slug}` : defaultModel;
    const { modelId, voiceId } = parseModelVoice(model, defaultModel, "", [namespacedModel]);
    const voice = voiceId || options.voice || voices[modelId]?.[0]?.id;
    const format = responseFormat === "json" ? "mp3" : responseFormat;

    const res = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credentials.apiKey}`,
        ...headers,
      },
      body: JSON.stringify({ model: modelId, input: text, voice, response_format: format }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || `OpenRouter TTS failed: ${res.status}`);
    }

    if (responseFormat === "json") return responseToBase64(res, format);

    return {
      success: true,
      response: new Response(res.body, {
        headers: {
          "Content-Type": res.headers.get("content-type") || (format === "mp3" ? "audio/mpeg" : `audio/${format}`),
          "Access-Control-Allow-Origin": "*",
        },
      }),
    };
  },
};
