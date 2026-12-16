import { getApiKeys } from "@/lib/localDb";
import { isRestrictedKeyModelAllowed } from "@/sse/services/keyAccess.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { getModelMeta } from "open-sse/config/providerModels.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { unwrapClineEnvelope } from "open-sse/shared/clineEnvelope.js";
import { UPDATER_CONFIG } from "@/shared/constants/config";
import { getConsistentMachineId } from "@/shared/utils/machineId";

const CLI_TOKEN_SALT = "9r-cli-auth";

export const DEFAULT_MODEL_TEST_TIMEOUT_MS = 60000;

export function getModelTestTimeoutMs() {
  const envVal = process.env.MODEL_TEST_TIMEOUT_MS;
  if (envVal && !isNaN(Number(envVal))) {
    return Math.max(5000, Number(envVal));
  }
  return DEFAULT_MODEL_TEST_TIMEOUT_MS;
}

function createSilentWavFile() {
  const sampleRate = 16000;
  const channels = 1;
  const bitsPerSample = 16;
  const durationMs = 250;
  const sampleCount = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = sampleCount * channels * (bitsPerSample / 8);
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset, value) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * (bitsPerSample / 8), true);
  view.setUint16(32, channels * (bitsPerSample / 8), true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  return new Blob([buffer], { type: "audio/wav" });
}

async function getInternalHeaders(model) {
  let apiKey = null;
  try {
    const keys = await getApiKeys();
    // Prefer an unrestricted key so a dashboard model test is not refused just
    // because the first key happens to be restricted.
    const activeKeys = keys.filter((k) => k.isActive !== false && k.key);
    const unrestricted = activeKeys.find((k) => !k.access?.restricted);
    apiKey = (unrestricted || activeKeys[0])?.key || null;
    if (!unrestricted) {
      for (const key of activeKeys) {
        if (await isRestrictedKeyModelAllowed({ allow: key.access.allow || [] }, model)) {
          apiKey = key.key;
          break;
        }
      }
    }
  } catch {}

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  headers["x-9r-cli-token"] = await getConsistentMachineId(CLI_TOKEN_SALT);
  return headers;
}

export async function pingModelByKind(model, kind, baseUrl = `http://127.0.0.1:${process.env.PORT || UPDATER_CONFIG.appPort}`) {
  // Chat strips the context marker before enforcing key access.
  const accessModel = kind === "llm" ? stripModelContextMarker(model).model : model;
  const headers = await getInternalHeaders(accessModel);
  const start = Date.now();
  const timeoutMs = getModelTestTimeoutMs();

  try {
    if (kind === "embedding") {
      const res = await fetch(`${baseUrl}/api/v1/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, input: "test" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - start;
      const rawText = await res.text().catch(() => "");
      let parsed = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

      if (!res.ok) {
        const detail = parsed?.error?.message || parsed?.error || rawText;
        return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
      }
      const hasEmbedding = Array.isArray(parsed?.data) && parsed.data.length > 0 && Array.isArray(parsed.data[0]?.embedding);
      if (!hasEmbedding) {
        return { ok: false, latencyMs, status: res.status, error: "Provider returned no embedding data" };
      }
      return { ok: true, latencyMs, error: null, status: res.status };
    }

    if (kind === "image") {
      const res = await fetch(`${baseUrl}/api/v1/images/generations`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, prompt: "test" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - start;
      const rawText = await res.text().catch(() => "");
      let parsed = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

      if (!res.ok) {
        const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
        return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
      }

      const hasImages = Array.isArray(parsed?.data) && parsed.data.length > 0;
      if (!hasImages) {
        return { ok: false, latencyMs, status: res.status, error: "Provider returned no image data for this model" };
      }
      return { ok: true, latencyMs, error: null, status: res.status };
    }

    if (kind === "video") {
      const res = await fetch(`${baseUrl}/api/v1/videos/generations`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          prompt: "A calm ocean wave at sunrise",
          resolution: "720P",
          ratio: "16:9",
          duration: 5,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - start;
      const rawText = await res.text().catch(() => "");
      let parsed = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

      if (!res.ok) {
        const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
        return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
      }

      const hasVideoJob = Boolean(parsed?.id || parsed?.request_id || parsed?.video?.url || parsed?.status);
      if (!hasVideoJob) {
        return { ok: false, latencyMs, status: res.status, error: "Provider returned no video job or URL for this model" };
      }
      return { ok: true, latencyMs, error: null, status: res.status };
    }

    if (kind === "stt") {
      const form = new FormData();
      const sampleAudio = createSilentWavFile();
      form.append("file", sampleAudio, "test.wav");
      form.append("model", model);

      const res = await fetch(`${baseUrl}/api/v1/audio/transcriptions`, {
        method: "POST",
        headers: Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== "content-type")),
        body: form,
        signal: AbortSignal.timeout(timeoutMs || 15000),
      });
      const latencyMs = Date.now() - start;
      const rawText = await res.text().catch(() => "");
      let parsed = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

      if (!res.ok) {
        const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
        return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
      }

      const text = typeof parsed?.text === "string" ? parsed.text : "";
      if (!text.trim()) {
        return { ok: false, latencyMs, status: res.status, error: "Provider returned no transcription text for this model" };
      }
      return { ok: true, latencyMs, error: null, status: res.status };
    }

    if (kind === "systemone") {
      const slashIdx = typeof model === "string" ? model.indexOf("/") : -1;
      const rawProvider = slashIdx > 0 ? model.slice(0, slashIdx) : "";
      const rawModelId = slashIdx > 0 ? model.slice(slashIdx + 1) : model;
      const resolvedProvider = rawProvider ? (resolveProviderId(rawProvider) || rawProvider) : "";
      const meta = resolvedProvider ? (getModelMeta(resolvedProvider, rawModelId) || getModelMeta(rawProvider, rawModelId)) : null;
      const isFieldsShape = meta?.payloadShape === "fields";

      const res = await fetch(`${baseUrl}/api/v1/systemone`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          state: "Customer: I was charged twice for my order this morning.",
          ...(isFieldsShape
            ? {
                fields: {
                  probe: { type: "text", instructions: "Extract the billing issue reported by the customer." },
                },
              }
            : {
                questions: {
                  probe: { type: "noul", instructions: "Is the customer reporting a billing problem?" },
                },
              }),
        }),
        signal: AbortSignal.timeout(timeoutMs || 15000),
      });
      const latencyMs = Date.now() - start;

      const rawText = await res.text().catch(() => "");
      let parsed = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

      if (!res.ok) {
        const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
        return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 240)}` : ""}`, status: res.status };
      }

      const answerMap = isFieldsShape
        ? (parsed?.fields || parsed?.values || parsed?.answers || parsed?.result)
        : parsed?.answers;
      const hasAnswers = answerMap && typeof answerMap === "object" && Object.keys(answerMap).length > 0;
      if (!hasAnswers) {
        return {
          ok: false,
          latencyMs,
          status: res.status,
          error: isFieldsShape
            ? "Provider returned no extracted fields for this model"
            : "Provider returned no answers for this model",
        };
      }
      return { ok: true, latencyMs, error: null, status: res.status };
    }

    const res = await fetch(`${baseUrl}/api/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        // 1024 tokens: reasoning models (ClinePass/kimi-k3, deepseek-v4-pro, etc.) spend
        // their budget on chain-of-thought before emitting an answer. A tiny probe like
        // max_tokens:16 starves the answer and yields a false "no choices" failure.
        // See issue #3010.
        max_tokens: 1024,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
      signal: AbortSignal.timeout(timeoutMs || 15000),
    });
    const latencyMs = Date.now() - start;

    const rawText = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    // Unwrap before the choices checks below. No-op for providers that do not
    // opt in via transport.quirks.clineEnvelope.
    const providerId = resolveProviderId(String(model).split("/")[0]);
    parsed = unwrapClineEnvelope(parsed, providerId);

    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
      return { ok: false, latencyMs, error: `HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 500)}` : ""}`, status: res.status };
    }

    const providerStatus = parsed?.status;
    const providerMsg = parsed?.msg || parsed?.message;
    const hasProviderErrorStatus = providerStatus !== undefined
      && providerStatus !== null
      && String(providerStatus) !== "200"
      && String(providerStatus) !== "0";
    if (hasProviderErrorStatus && providerMsg) {
      return {
        ok: false,
        latencyMs,
        status: res.status,
        error: `Provider status ${providerStatus}: ${String(providerMsg).slice(0, 240)}`,
      };
    }

    if (parsed?.error) {
      const providerError = parsed?.error?.message || parsed?.error || "Provider returned an error";
      return {
        ok: false,
        latencyMs,
        status: res.status,
        error: String(providerError).slice(0, 240),
      };
    }

    const hasChoices = Array.isArray(parsed?.choices) && parsed.choices.length > 0;

    // Soft-pass (issue #3010): a reasoning model may burn its whole budget on
    // chain-of-thought and return finish_reason:"length" with empty content but
    // non-empty reasoning/thinking. That's a successful connection, not a failure.
    const firstChoice = parsed?.choices?.[0] || {};
    const hasReasoning =
      firstChoice.message?.reasoning ||
      firstChoice.message?.reasoning_content ||
      firstChoice.message?.thinking ||
      firstChoice.message?.thinking_content;
    const contentEmpty = !String(firstChoice.message?.content || "").trim();
    if (hasChoices && firstChoice.finish_reason === "length" && contentEmpty && hasReasoning) {
      return { ok: true, latencyMs, error: null, status: res.status, note: "reasoning-only response (length-limited)" };
    }

    if (!hasChoices) {
      return {
        ok: false,
        latencyMs,
        status: res.status,
        error: "Provider returned no completion choices for this model",
      };
    }

    return { ok: true, latencyMs, error: null, status: res.status };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const isTimeout =
      err?.name === "TimeoutError" ||
      err?.name === "AbortError" ||
      /timeout|aborted/i.test(err?.message || "");

    if (isTimeout) {
      return {
        ok: false,
        latencyMs,
        status: 504,
        error: `Model probe timed out after ${Math.round(timeoutMs / 1000)}s (upstream model took too long to respond or account fallback chain was slow)`,
      };
    }

    return {
      ok: false,
      latencyMs,
      status: 500,
      error: `Model probe failed: ${err?.message || "Unknown error"}`,
    };
  }
}
