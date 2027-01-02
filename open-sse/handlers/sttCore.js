import { Buffer } from "node:buffer";
import { createErrorResult } from "../utils/error.js";
import { transcribeGeminiLive } from "./geminiLiveStt.js";
import { transcribeCodex } from "./codexStt.js";
import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

// Next.js polyfills globalThis.FormData with a Web API implementation that lacks
// internal undici symbols. When passed to fetch(), undici cannot serialize it as
// multipart and falls back to String(body) ("[object FormData]" with text/plain).
// Using undici's FormData ensures fetch() serializes multipart bodies correctly.
let FormDataImpl = globalThis.FormData;
try {
  const undici = await import("undici");
  if (undici?.FormData) FormDataImpl = undici.FormData;
} catch {
  // Fall back to globalThis.FormData in lightweight test harnesses where undici is omitted
}
const FormData = FormDataImpl;

// Build auth headers from sttConfig + token
function buildAuthHeaders(cfg, token) {
  if (!token) return {};
  switch (cfg.authHeader) {
    case "basic":      return { "Authorization": `Basic ${token}` };
    case "bearer":     return { "Authorization": `Bearer ${token}` };
    case "token":      return { "Authorization": `Token ${token}` };
    case "x-api-key":  return { "x-api-key": token };
    case "xi-api-key": return { "xi-api-key": token };
    case "key":        return { "Authorization": `Key ${token}` };
    default:           return { "Authorization": `Bearer ${token}` };
  }
}

// Map browser file MIME / ext → audio MIME for binary formats (deepgram/HF)
function resolveAudioContentType(file) {
  const t = (file.type || "").toLowerCase();
  if (t.startsWith("audio/")) return t;
  const name = typeof file.name === "string" ? file.name.toLowerCase() : "";
  const ext = name.includes(".") ? name.split(".").pop() : "";
  const map = { mp3: "audio/mpeg", mp4: "audio/mp4", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", webm: "audio/webm", aac: "audio/aac", opus: "audio/opus" };
  return map[ext] || "application/octet-stream";
}

async function upstreamError(res) {
  let txt = "";
  try { txt = await res.text(); } catch {}
  let msg = txt || `Upstream error (${res.status})`;
  try { const j = JSON.parse(txt); msg = j?.error?.message || j?.error || j?.message || msg; } catch {}
  return createErrorResult(res.status, typeof msg === "string" ? msg : JSON.stringify(msg));
}

// Inworld reads multipart parts in order. Never forward a client URL or an
// arbitrary model namespace with the account's Basic credential.
async function transcribeInworld(cfg, file, model, token, formData, signal, proxyOptions) {
  if (!token) return createErrorResult(HTTP_STATUS.UNAUTHORIZED, "Missing Inworld API key");
  if (signal?.aborted) return createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, "Transcription cancelled");
  if (!PROVIDER_MODELS.inworld?.some(m => m.kind === "stt" && m.id === model)) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Unsupported Inworld transcription model");
  }
  if (typeof file.arrayBuffer !== "function" || !file.size) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Expected a non-empty audio file");
  }
  // The upstream limit includes the config and multipart boundaries.
  if (file.size >= cfg.maxRequestBytes) return createErrorResult(413, "Inworld uploads must fit within 16 MiB including multipart data");
  const format = String(formData.get("response_format") || "json").trim().toLowerCase();
  const timestamps = [...formData.getAll("timestamp_granularities"), ...formData.getAll("timestamp_granularities[]")];
  const language = formData.get("language");
  if (!["json", "text", "verbose_json"].includes(format) ||
      formData.getAll("stream").some(value => value !== "false") ||
      timestamps.some(value => value !== "word" || format !== "verbose_json") ||
      (language != null && (typeof language !== "string" || !language.trim() || language.length > 35))) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Use a language hint, non-streaming json, text or verbose_json, and word timestamps only with verbose_json");
  }

  const config = { modelId: `inworld/${model}`, audioEncoding: "AUTO_DETECT" };
  if (language) config.language = language.trim();
  if (format === "verbose_json") config.includeWordTimestamps = true;
  const body = new FormData();
  body.append("transcribeConfig", new Blob([JSON.stringify(config)], { type: "application/json" }));
  body.append("file", file, file.name || "audio");
  const timeout = AbortSignal.timeout(cfg.timeoutMs);
  try {
    const res = await proxyAwareFetch(cfg.baseUrl, {
      method: "POST", headers: buildAuthHeaders(cfg, token), body, redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }, proxyOptions);
    if (!res.ok) {
      await res.body?.cancel();
      return createErrorResult(res.status >= 400 ? res.status : HTTP_STATUS.BAD_GATEWAY, "Inworld transcription request failed");
    }
    const data = await res.json();
    const transcript = data?.transcription;
    if (typeof transcript?.transcript !== "string" || transcript.isFinal === false) {
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Inworld did not return a final transcript");
    }
    if (format === "text") return textResponse(transcript.transcript);
    const output = { text: transcript.transcript };
    if (format === "verbose_json") {
      const ms = data.usage?.transcribedAudioMs;
      if (Number.isFinite(ms) && ms >= 0) output.duration = ms / 1000;
      if (Array.isArray(transcript.wordTimestamps)) {
        output.words = transcript.wordTimestamps
          .filter(w => typeof w?.word === "string" && Number.isFinite(w.startTimeMs) && w.startTimeMs >= 0 &&
            Number.isFinite(w.endTimeMs) && w.endTimeMs >= w.startTimeMs)
          .map(w => ({ word: w.word, start: w.startTimeMs / 1000, end: w.endTimeMs / 1000 }));
      }
    }
    return jsonResponse(output);
  } catch {
    if (timeout.aborted || signal?.aborted) return createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, "Inworld transcription interrupted");
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Inworld transcription endpoint unavailable");
  }
}

// xAI file transcription uses a fixed endpoint and requires the file field last.
async function transcribeXai(cfg, file, model, token, formData, signal, proxyOptions) {
  if (typeof file.arrayBuffer !== "function" || file.size === 0) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Expected a non-empty audio file");
  }
  const responseFormat = String(formData.get("response_format") ?? "").trim().toLowerCase() || "json";
  if (!["json", "text", "verbose_json"].includes(responseFormat) || formData.get("stream") === "true") {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "xAI file transcription supports json, text, and verbose_json without streaming");
  }
  const timestamps = [...formData.getAll("timestamp_granularities"), ...formData.getAll("timestamp_granularities[]")];
  if (timestamps.some((value) => value !== "word")) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "xAI file transcription supports word timestamps");
  }

  const fd = new FormData();
  fd.append("model", model);
  for (const key of ["language", "format", "multichannel", "channels", "diarize", "filler_words",
    "vad_threshold", "show_redacted_text", "keyterm", "redact"]) {
    const values = formData.getAll(key);
    const repeatable = key === "keyterm" || key === "redact";
    if ((!repeatable && values.length > 1) || values.some((value) => typeof value !== "string" || !value.trim())) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Invalid xAI transcription parameter: ${key}`);
    }
    for (const value of values) fd.append(key, value);
  }
  fd.append("file", file, file.name || "audio.wav");

  let res;
  try {
    res = await proxyAwareFetch(cfg.baseUrl, {
      method: "POST", headers: buildAuthHeaders(cfg, token), body: fd, signal, redirect: "error",
    }, proxyOptions);
  } catch {
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "xAI transcription endpoint unavailable");
  }
  if (!res.ok) {
    await res.body?.cancel();
    return createErrorResult(res.status >= 400 ? res.status : HTTP_STATUS.BAD_GATEWAY, "xAI transcription request failed");
  }
  const data = await res.json().catch(() => null);
  if (typeof data?.text !== "string") return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "xAI did not return a transcript");
  if (responseFormat === "text") return textResponse(data.text);
  if (responseFormat === "verbose_json" && Array.isArray(data.words)) {
    const words = data.words.map((word) => typeof word?.text === "string" ? { ...word, word: word.text } : word);
    return jsonResponse({ ...data, words });
  }
  return jsonResponse(data);
}

// Deepgram: raw binary POST + model query param
async function transcribeDeepgram(cfg, file, model, token, formData) {
  const url = new URL(cfg.baseUrl);
  url.searchParams.set("model", model);
  url.searchParams.set("smart_format", "true");
  url.searchParams.set("punctuate", "true");
  const lang = formData.get("language");
  if (typeof lang === "string" && lang.trim()) url.searchParams.set("language", lang.trim());
  else url.searchParams.set("detect_language", "true");

  const buf = await file.arrayBuffer();
  const res = await fetch(url, {
    method: "POST",
    headers: { ...buildAuthHeaders(cfg, token), "Content-Type": resolveAudioContentType(file) },
    body: buf,
  });
  if (!res.ok) return upstreamError(res);
  const data = await res.json();
  const text = data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "";
  return jsonResponse({ text });
}

// AssemblyAI: upload → submit → poll (max 120s)
async function transcribeAssemblyAI(cfg, file, model, token) {
  const auth = buildAuthHeaders(cfg, token);
  const buf = await file.arrayBuffer();
  const up = await fetch("https://api.assemblyai.com/v2/upload", {
    method: "POST", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: buf,
  });
  if (!up.ok) return upstreamError(up);
  const { upload_url } = await up.json();

  const sub = await fetch(cfg.baseUrl, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ audio_url: upload_url, speech_models: [model], language_detection: true }),
  });
  if (!sub.ok) return upstreamError(sub);
  const { id } = await sub.json();

  const start = Date.now();
  while (Date.now() - start < 120_000) {
    await new Promise((r) => setTimeout(r, 2000));
    const poll = await fetch(`${cfg.baseUrl}/${id}`, { headers: auth });
    if (!poll.ok) continue;
    const r = await poll.json();
    if (r.status === "completed") return jsonResponse({ text: r.text || "" });
    if (r.status === "error") return createErrorResult(500, r.error || "AssemblyAI failed");
  }
  return createErrorResult(504, "AssemblyAI timeout after 120s");
}

// Nvidia NIM: multipart, normalize response
async function transcribeNvidia(cfg, file, model, token) {
  const fd = new FormData();
  fd.append("file", file, file.name || "audio.wav");
  fd.append("model", model);
  const res = await fetch(cfg.baseUrl, { method: "POST", headers: buildAuthHeaders(cfg, token), body: fd });
  if (!res.ok) return upstreamError(res);
  const data = await res.json();
  return jsonResponse({ text: data.text || data.transcript || "" });
}

// Gemini: generateContent with inline_data audio + transcription prompt
async function transcribeGemini(cfg, file, model, token, formData) {
  const buf = await file.arrayBuffer();
  const b64 = Buffer.from(buf).toString("base64");
  const mime = resolveAudioContentType(file);
  const lang = formData.get("language");
  const userPrompt = formData.get("prompt");
  let promptText = userPrompt && typeof userPrompt === "string" && userPrompt.trim()
    ? userPrompt.trim()
    : "Generate a transcript of the speech. Return only the transcribed text, no commentary.";
  if (typeof lang === "string" && lang.trim()) promptText += ` Language: ${lang.trim()}.`;

  const url = `${cfg.baseUrl}/${model}:generateContent?key=${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: promptText }, { inline_data: { mime_type: mime, data: b64 } }] }],
    }),
  });
  if (!res.ok) return upstreamError(res);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "";
  return jsonResponse({ text });
}

// ElevenLabs Scribe: multipart POST /v1/speech-to-text (xi-api-key).
// Optional renderings (srt/vtt/seg_json) come back as `additional_formats`; the
// requested one is served verbatim instead of being fabricated from the JSON body.
async function transcribeElevenLabs(cfg, file, model, token, formData) {
  const fd = new FormData();
  fd.append("file", file, file.name || "audio.wav");
  fd.append("model_id", model);

  const get = (k) => {
    const v = formData?.get?.(k);
    return typeof v === "string" ? v.trim() : "";
  };
  // Blank language_code → upstream auto-detect, so the field is omitted entirely.
  const language = get("language");
  if (language) fd.append("language_code", language);

  const granularity = get("timestamps_granularity");
  if (["word", "character", "none"].includes(granularity)) {
    fd.append("timestamps_granularity", granularity);
  }
  if (get("tag_audio_events") === "true") fd.append("tag_audio_events", "true");

  // diarize and num_speakers are mutually exclusive upstream; diarize wins when both
  // are sent so the request stays valid instead of erroring.
  const numSpeakers = get("num_speakers");
  const num = Number(numSpeakers);
  if (get("diarize") === "true") {
    fd.append("diarize", "true");
  } else if (Number.isInteger(num) && num >= 1 && num <= 32) {
    fd.append("num_speakers", String(num));
  }

  const fmt = get("response_format").toLowerCase() || "json";
  const formats = cfg.responseFormats || {};
  // subtitle/caption formats are returned as raw text, not a JSON envelope
  const rawFormat = { srt: formats.subtitles, vtt: formats.captions }[fmt];
  const extraFormat = rawFormat || (fmt === "verbose_json" ? formats.segments : null);
  if (extraFormat) {
    fd.append("additional_formats", JSON.stringify([{ format: extraFormat }]));
  }

  const res = await fetch(cfg.baseUrl, { method: "POST", headers: buildAuthHeaders(cfg, token), body: fd });
  if (!res.ok) return upstreamError(res);

  const data = await res.json();
  const text = typeof data?.text === "string" ? data.text : "";
  const segments = extractAdditionalFormat(data, extraFormat);

  if (rawFormat) return textResponse(segments ?? text);
  if (fmt === "verbose_json") {
    return jsonResponse({
      text,
      language: data?.language_code ?? null,
      ...(data?.language_probability != null ? { language_probability: data.language_probability } : {}),
      ...(Array.isArray(data?.words) ? { words: data.words } : {}),
      ...(data?.num_speakers != null ? { num_speakers: data.num_speakers } : {}),
      // Real segments only when the upstream render was requested — never
      // synthesized, so transports diffed by clients don't show invented timings.
      ...(segments ? { segments } : {}),
    });
  }
  if (fmt === "text") return textResponse(text);
  return jsonResponse({ text });
}

// ElevenLabs returns `additional_formats[].content` as a plain string (srt/vtt) or
// as a JSON *string* holding the segment render (seg_json). Returns null when the
// render is absent or unparseable so callers can fall back rather than guess.
function extractAdditionalFormat(data, format) {
  if (!format || !Array.isArray(data?.additional_formats)) return null;
  const content = data.additional_formats.find((f) => f?.format === format)?.content;
  if (typeof content !== "string") return null;
  if (format !== "seg_json") return content;
  try { return JSON.parse(content); } catch { return null; }
}

function textResponse(body) {
  return {
    success: true,
    response: new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" },
    }),
  };
}

// HuggingFace: POST raw binary to {baseUrl}/{model_id}
async function transcribeHuggingFace(cfg, file, model, token) {
  if (model.includes("..") || model.includes("//")) return createErrorResult(400, "Invalid model ID");
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/${model}`;
  const buf = await file.arrayBuffer();
  const res = await fetch(url, {
    method: "POST",
    headers: { ...buildAuthHeaders(cfg, token), "Content-Type": resolveAudioContentType(file) },
    body: buf,
  });
  if (!res.ok) return upstreamError(res);
  const data = await res.json();
  return jsonResponse({ text: data.text || "" });
}

// Default: OpenAI/Groq/Whisper-compatible multipart
async function transcribeOpenAICompatible(cfg, file, model, token, formData) {
  const fd = new FormData();
  fd.append("file", file, file.name || "audio.wav");
  fd.append("model", model);
  for (const k of ["language", "prompt", "response_format", "temperature"]) {
    const v = formData.get(k);
    if (v !== null && v !== undefined && v !== "") fd.append(k, v);
  }
  const res = await fetch(cfg.baseUrl, { method: "POST", headers: buildAuthHeaders(cfg, token), body: fd });
  if (!res.ok) return upstreamError(res);
  const ct = res.headers.get("content-type") || "application/json";
  const txt = await res.text();
  return { success: true, response: new Response(txt, { status: 200, headers: { "Content-Type": ct, "Access-Control-Allow-Origin": "*" } }) };
}

function jsonResponse(obj) {
  return {
    success: true,
    response: new Response(JSON.stringify(obj), {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    }),
  };
}

// Model-level transport marker (registry models[].transport, e.g. the Gemini
// live STT entry's "gemini-live", or a custom model's stored transport).
// Dispatch reads the marker — never a hardcoded model id — so new realtime
// providers extend sttCore through data, not code.
function resolveModelTransport(provider, model) {
  const key = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const models = PROVIDER_MODELS[key] || PROVIDER_MODELS[provider];
  if (!Array.isArray(models)) return null;
  const entry = models.find((m) => m && m.id === model && (m.kind || "llm") === "stt");
  const marker = typeof entry?.transport === "string" ? entry.transport.trim() : "";
  return marker || null;
}

/**
 * STT core handler — dispatch by model transport marker, else sttConfig.format.
 * `transport` is the caller-supplied marker override (custom models resolve
 * it in the app layer; built-ins fall back to the registry entry marker).
 * @returns {Promise<{success, response, status?, error?}>}
 */
export async function handleSttCore({ provider, model, formData, credentials, sttConfig, transport, signal, proxyOptions }) {
  const file = formData.get("file");
  if (!file) return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Missing required field: file");

  let cfg = sttConfig;
  if (!cfg) return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Provider '${provider}' does not support STT`);

  // OAuth transcription uses a fixed ChatGPT endpoint; never honor connection URL overrides.
  if (provider === "codex" && cfg.format === "codex-transcribe") {
    return transcribeCodex({ formData, credentials, signal, proxyOptions });
  }
  if (provider === "xai" && cfg.format === "xai-stt") {
    if (!credentials?.apiKey) return createErrorResult(HTTP_STATUS.UNAUTHORIZED, "No API key for xAI transcription");
    return transcribeXai(cfg, file, model, credentials.apiKey, formData, signal, proxyOptions);
  }

  if (provider === "inworld" && cfg.format === "inworld-stt") {
    return transcribeInworld(cfg, file, model, credentials?.apiKey, formData, signal, proxyOptions);
  }

  // Per-connection endpoint override. Registry entries carry a fixed baseUrl,
  // which is right for a named cloud service but useless for a self-hosted one
  // whose address only the operator knows. Opt-in: absent unless the connection
  // sets it, so cloud providers are untouched. Mirrors the custom embedding
  // providers, which already resolve baseUrl the same way.
  const overrideUrl = credentials?.providerSpecificData?.baseUrl;
  if (overrideUrl) cfg = { ...cfg, baseUrl: String(overrideUrl).replace(/\/+$/, "") };

  const token = cfg.authType === "none" ? null : (credentials?.apiKey || credentials?.accessToken);
  if (cfg.authType !== "none" && !token) {
    return createErrorResult(HTTP_STATUS.UNAUTHORIZED, `No credentials for STT provider: ${provider}`);
  }

  // Format-switch extension: an explicit caller marker wins over the registry
  // marker; with neither, the provider-default sttConfig.format applies.
  const marker = (typeof transport === "string" && transport.trim()) ? transport.trim() : resolveModelTransport(provider, model);

  try {
    switch (marker || cfg.format) {
      case "gemini-live": {
        const live = await transcribeGeminiLive({ cfg, file, model, token, formData, mimeType: resolveAudioContentType(file), signal });
        // response_format parity with the OpenAI-compatible transport: default
        // envelope stays {text}; verbose_json adds segments mapped from the
        // Live API's incremental inputTranscription deltas. Those frames carry
        // NO timestamps, so segments expose {id,text} only (id = delta order,
        // Whisper-compatible 0-based) — start/end/duration are deliberately
        // absent rather than fabricated as zeros, which would misrepresent
        // provider data to callers diffing transports.
        const fmt = typeof formData?.get === "function"
          ? String(formData.get("response_format") ?? "").trim().toLowerCase()
          : "";
        if (fmt === "verbose_json") {
          return jsonResponse({ text: live.text, segments: live.chunks.map((segText, id) => ({ id, text: segText })) });
        }
        return jsonResponse({ text: live.text });
      }
      case "deepgram":        return await transcribeDeepgram(cfg, file, model, token, formData);
      case "assemblyai":      return await transcribeAssemblyAI(cfg, file, model, token);
      case "nvidia-asr":      return await transcribeNvidia(cfg, file, model, token);
      case "huggingface-asr": return await transcribeHuggingFace(cfg, file, model, token);
      case "gemini-stt":      return await transcribeGemini(cfg, file, model, token, formData);
      case "elevenlabs-stt":  return await transcribeElevenLabs(cfg, file, model, token, formData);
      default:                return await transcribeOpenAICompatible(cfg, file, model, token, formData);
    }
  } catch (err) {
    return createErrorResult(err.status || HTTP_STATUS.BAD_GATEWAY, err.message || "STT request failed");
  }
}
