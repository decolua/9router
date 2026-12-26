import { PROVIDER_MEDIA } from "../../providers/index.js";
import { FETCH_CONNECT_TIMEOUT_MS, HTTP_STATUS } from "../../config/runtimeConfig.js";
import { createErrorResult } from "../../utils/error.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { parseModelVoice } from "./_base.js";

const { baseUrl, defaultModel, defaultVoice } = PROVIDER_MEDIA.mistral.ttsConfig;
const audioFormats = new Set(["mp3", "wav", "pcm", "flac", "opus"]);
const nativeOptions = ["ref_audio", "phoneme_hints", "expressiveness", "conversation_history", "watermarking"];

export default {
  async synthesize(text, model, credentials, responseFormat, { options = {} } = {}) {
    if (!credentials?.apiKey) {
      return createErrorResult(HTTP_STATUS.SERVICE_UNAVAILABLE, "Configure a Mistral API key in 9Router");
    }

    const { modelId, voiceId } = parseModelVoice(model, "", defaultVoice, [defaultModel]);
    if (modelId !== defaultModel) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Select the Mistral Voxtral TTS 3 model");
    }

    const format = responseFormat === "json" ? "mp3" : responseFormat;
    if (!audioFormats.has(format)) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Mistral speech supports mp3, wav, pcm, flac and opus");
    }

    const voice = options.voice_id ?? options.voice ?? voiceId;
    const stream = options.stream === true;
    const body = { model: modelId, input: text, response_format: format };
    if (options.ref_audio === undefined) {
      if (typeof voice !== "string" || !voice.trim()) {
        return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Select a Mistral speech voice");
      }
      body.voice_id = voice;
    }
    for (const option of nativeOptions) {
      if (options[option] !== undefined) body[option] = options[option];
    }
    if (stream) body.stream = true;

    const proxyOptions = credentials.providerSpecificData;
    // The connection deadline must not cut off an active speech stream.
    const controller = stream ? new AbortController() : null;
    const signal = controller?.signal ?? AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS);
    const timer = controller ? setTimeout(() => controller.abort(), FETCH_CONNECT_TIMEOUT_MS) : null;
    const upstream = await proxyAwareFetch(baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credentials.apiKey}`,
        "Content-Type": "application/json",
        Accept: stream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    }, { ...proxyOptions, proxyPoolId: proxyOptions?.connectionProxyPoolId })
      .catch(() => null)
      .finally(() => clearTimeout(timer));

    if (!upstream) {
      if (signal.aborted) {
        return createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, "Mistral speech endpoint timed out");
      }
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Mistral speech endpoint unavailable");
    }
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      return createErrorResult(upstream.status >= 400 ? upstream.status : HTTP_STATUS.BAD_GATEWAY,
        "Mistral speech request failed");
    }

    if (stream) {
      const contentType = upstream.headers.get("Content-Type");
      if (!upstream.body || !contentType?.toLowerCase().startsWith("text/event-stream")) {
        await upstream.body?.cancel().catch(() => {});
        return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Mistral did not return a speech event stream");
      }
      return {
        success: true,
        response: new Response(upstream.body, {
          headers: {
            "Content-Type": contentType,
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        }),
      };
    }

    const result = await upstream.json().catch(() => null);
    if (typeof result?.audio_data !== "string" || !result.audio_data) {
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Mistral returned no speech audio");
    }
    return { base64: result.audio_data, format };
  },
};
