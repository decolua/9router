import { FormData } from "undici";
import { createErrorResult } from "../utils/error.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";

export async function transcribeOpenAIFile({ cfg, file, model, formData, credentials, signal, proxyOptions }) {
  if (!credentials?.apiKey) return createErrorResult(401, "Configure an OpenAI API key");
  if (!(file instanceof Blob) || !file.size) return createErrorResult(400, "Expected a non-empty audio file");
  const body = new FormData();
  body.set("file", file, file.name || "audio.wav");
  body.set("model", model);
  const stream = formData.get("stream") ?? "false";
  if (!["true", "false"].includes(stream)) return createErrorResult(400, "Expected boolean stream");
  for (const field of ["prompt", "language", "response_format", "stream"]) {
    const value = formData.get(field);
    if (value !== null && typeof value !== "string") return createErrorResult(400, "Invalid " + field);
    if (value) body.set(field, value);
  }
  for (const [field, value] of formData) {
    const key = field.replace(/\[\]$/, "");
    if (key !== "keywords" && key !== "languages") continue;
    if (typeof value !== "string" || !value.trim()) return createErrorResult(400, "Invalid " + field);
    body.append(key + "[]", value);
  }
  const route = credentials.providerSpecificData;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), FETCH_CONNECT_TIMEOUT_MS);
  try {
    const upstream = await proxyAwareFetch(cfg.baseUrl, {
      method: "POST", redirect: "error", body,
      signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      headers: { Authorization: "Bearer " + credentials.apiKey },
    }, proxyOptions || { ...route, proxyPoolId: route?.connectionProxyPoolId });
    const type = upstream.headers.get("content-type")?.split(";")[0].trim();
    const allowed = stream === "true" ? ["text/event-stream"] : ["application/json", "text/plain"];
    if (!upstream.ok || !upstream.body || !allowed.includes(type)) {
      await upstream.body?.cancel();
      return createErrorResult(upstream.status >= 400 ? upstream.status : 502, "OpenAI transcription failed");
    }
    return { success: true, response: new Response(upstream.body, { headers: {
      "Content-Type": type, "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store",
    } }) };
  } catch {
    return createErrorResult(signal?.aborted || timeout.signal.aborted ? 504 : 502, "OpenAI transcription unavailable");
  } finally {
    // The connect deadline must not truncate an active transcript stream.
    clearTimeout(timer);
  }
}
