// Compatible node TTS adapter (openai-compatible-* / anthropic-compatible-*)
// Sends POST {baseUrl}/audio/speech using Authorization: Bearer + customHeaders.
// Anthropic-compatible nodes also include x-api-key and anthropic-version headers.
import { Buffer } from "node:buffer";

function sanitizeBaseUrl(raw) {
  let base = String(raw || "").trim().replace(/\/+$/, "");
  if (base.endsWith("/audio/speech")) {
    base = base.slice(0, -"/audio/speech".length);
  } else if (base.endsWith("/messages")) {
    base = base.slice(0, -"/messages".length);
  }
  return base;
}

function hasHeader(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === target);
}

export default {
  async synthesize(text, model, credentials, responseFormat = "mp3", ctx = {}) {
    const providerId = String(credentials?.provider || ctx?.provider || "");
    const isAnthropic = providerId.startsWith("anthropic-compatible-");
    const base = sanitizeBaseUrl(credentials?.providerSpecificData?.baseUrl);
    if (!base) {
      throw new Error("Compatible TTS provider requires baseUrl in providerSpecificData");
    }

    const apiKey = credentials?.apiKey || credentials?.accessToken || "";
    const customHeaders = credentials?.providerSpecificData?.customHeaders;
    const headers = { "Content-Type": "application/json" };

    if (customHeaders && typeof customHeaders === "object" && !Array.isArray(customHeaders)) {
      for (const [k, v] of Object.entries(customHeaders)) {
        if (k && k.trim() && v != null) headers[k.trim()] = String(v);
      }
    }

    if (apiKey) {
      if (!hasHeader(headers, "authorization")) {
        headers["Authorization"] = `Bearer ${apiKey}`;
      }
      if (isAnthropic && !hasHeader(headers, "x-api-key")) {
        headers["x-api-key"] = apiKey;
      }
    }
    if (isAnthropic && !hasHeader(headers, "anthropic-version")) {
      headers["anthropic-version"] = "2023-06-01";
    }

    const options = ctx?.options || {};
    // Keep full model ID intact so namespaced IDs with "/" (e.g. fish-audio/s2.1-pro-free,
    // heygen/heygen-voice-1-turbo, google/gemini-3.8-flash-lite-tts) are never split as voice.
    const ttsModel = typeof model === "string" ? model.trim() : "";
    const voice = typeof options.voice === "string" ? options.voice.trim() : "";

    const requestedFormat =
      typeof options.response_format === "string" && options.response_format !== "json"
        ? options.response_format
        : responseFormat !== "json"
          ? responseFormat
          : "mp3";

    const payload = {
      ...(ttsModel ? { model: ttsModel } : {}),
      ...(voice ? { voice } : {}),
      input: text,
      response_format: requestedFormat,
    };

    const res = await fetch(`${base}/audio/speech`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const message =
        err?.error?.message ||
        (typeof err?.error === "string" ? err.error : "") ||
        err?.message ||
        `Compatible TTS failed: ${res.status}`;
      const error = new Error(message);
      error.status = res.status;
      throw error;
    }

    const buf = await res.arrayBuffer();
    return { base64: Buffer.from(buf).toString("base64"), format: requestedFormat || "mp3" };
  },
};
