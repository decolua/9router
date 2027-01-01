import { Buffer } from "node:buffer";
import { FETCH_CONNECT_TIMEOUT_MS, HTTP_STATUS } from "../../config/runtimeConfig.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";
import { createErrorResult } from "../../utils/error.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";

const { baseUrl, auraUrl, maxCharacters } = PROVIDER_MEDIA.deepgram.ttsConfig;
const invalid = (message) => createErrorResult(HTTP_STATUS.BAD_REQUEST, message);

function validSpeed(speed, english) {
  const [min, max] = english ? [0.5, 1.5] : [0.85, 1.15];
  return Number.isFinite(speed) && speed >= min && speed <= max && Number.isInteger(speed * 20);
}

// Deepgram uses one model per voice. Never let a body field override the
// voice that passed the key access check.
async function synthesize(text, model, credentials, responseFormat, { options = {}, signal } = {}) {
  if (!credentials?.apiKey) return createErrorResult(HTTP_STATUS.UNAUTHORIZED, "A Deepgram API key is required");
  if (!/^(flux|aura(?:-2)?)-[a-z0-9]+-[a-z]{2,3}$/.test(model)) return invalid("Expected a Deepgram voice model");
  if (options.voice !== undefined && options.voice !== model) return invalid("Select the voice in the Deepgram model ID");
  if (options.stream) return invalid("Use batch mode for Deepgram speech");
  if (!["mp3", "wav", "json"].includes(responseFormat)) return invalid("Expected mp3, wav or json");

  const flux = model.startsWith("flux-");
  const url = new URL(flux ? baseUrl : auraUrl);
  const wav = responseFormat === "wav";
  url.searchParams.set("model", model);
  url.searchParams.set("encoding", wav ? "linear16" : "mp3");
  if (wav) url.searchParams.set("container", "wav");

  const { speed, expressivity, normalize_volume: normalize } = options;
  if (flux && (text.length > 2 * maxCharacters || Array.from(text).length > maxCharacters)) {
    return invalid(`Flux accepts up to ${maxCharacters} characters`);
  }
  if (speed !== undefined) {
    if (!flux || !validSpeed(speed, model.endsWith("-en"))) return invalid("Invalid speed for this Deepgram voice");
    url.searchParams.set("speed", speed);
  }
  if (expressivity !== undefined) {
    if (!flux || !Number.isInteger(expressivity) || Math.abs(expressivity) > 2) return invalid("Invalid Flux expressivity");
    url.searchParams.set("expressivity", expressivity);
  }
  if (normalize !== undefined) {
    if (!flux || typeof normalize !== "boolean") return invalid("Invalid Flux normalize_volume");
    url.searchParams.set("normalize_volume", normalize);
  }

  const proxy = credentials.providerSpecificData;
  const timeout = AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS);
  try {
    const upstream = await proxyAwareFetch(url.href, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Token ${credentials.apiKey}` },
      body: JSON.stringify({ text }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }, { ...proxy, proxyPoolId: proxy?.connectionProxyPoolId });

    const type = upstream.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    const expected = wav ? ["audio/wav", "audio/x-wav"] : ["audio/mpeg", "audio/mp3"];
    if (!upstream.ok || !expected.includes(type)) {
      await upstream.body?.cancel().catch(() => {});
      return createErrorResult(upstream.status >= 400 ? upstream.status : HTTP_STATUS.BAD_GATEWAY,
        "Deepgram did not return speech audio");
    }
    const audio = Buffer.from(await upstream.arrayBuffer());
    if (!audio.length) return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Deepgram returned empty audio");
    if (responseFormat === "json") return { base64: audio.toString("base64"), format: "mp3" };
    return {
      success: true,
      response: new Response(audio, {
        headers: { "Content-Type": expected[0], "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" },
      }),
    };
  } catch {
    if (signal?.aborted) return createErrorResult(HTTP_STATUS.REQUEST_TIMEOUT, "Speech request cancelled");
    return createErrorResult(timeout.aborted ? HTTP_STATUS.GATEWAY_TIMEOUT : HTTP_STATUS.BAD_GATEWAY,
      "Deepgram speech request failed");
  }
}

const deepgram = { synthesize };
export default deepgram;
