import { FORMATS } from "../../translator/formats.js";
import { needsTranslation } from "../../translator/index.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../utils/stream.js";
import { pipeWithDisconnect } from "../../utils/streamHandler.js";
import { PROVIDERS } from "../../config/providers.js";
import { HTTP_STATUS, STREAM_STALL_TIMEOUT_MS } from "../../config/runtimeConfig.js";
import { buildAbortedResponsesTerminalBytes } from "../../utils/responsesStreamHelpers.js";
import { buildStreamErrorBytes } from "../../utils/streamHelpers.js";
import { buildRequestDetail, extractRequestConfig, saveUsageStats, formatDoneLine } from "./requestDetail.js";
import { canonicalizeUsage } from "../../utils/usageTracking.js";
import { saveRequestDetail } from "@/lib/usageDb.js";
import { SSE_HEADERS_CORS as SSE_HEADERS } from "../../utils/sseConstants.js";
import { upstreamResponseHeaders } from "../../utils/upstreamHeaders.js";

// Codex returns Responses API SSE → which client format to translate INTO, by request sourceFormat.
// Gemini-family all map to ANTIGRAVITY decoder; unknown sources fall back to OPENAI.
const CODEX_SOURCE_TO_TARGET = {
  [FORMATS.OPENAI_RESPONSES]: FORMATS.OPENAI_RESPONSES,
  [FORMATS.CLAUDE]: FORMATS.CLAUDE,
  [FORMATS.ANTIGRAVITY]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI_CLI]: FORMATS.ANTIGRAVITY,
};

/**
 * Determine which SSE transform stream to use based on provider/format.
 */
function buildTransformStream({ provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, body, onStreamComplete, onTerminal, apiKey, credentials }) {
  const isDroidCLI = userAgent?.toLowerCase().includes("droid") || userAgent?.toLowerCase().includes("codex-cli");
  // Responses-API providers (e.g. codex) emit Responses SSE → translate into client format
  const isResponsesProvider = PROVIDERS[provider]?.format === FORMATS.OPENAI_RESPONSES;
  const needsCodexTranslation = isResponsesProvider && targetFormat === FORMATS.OPENAI_RESPONSES && !isDroidCLI;

  if (needsCodexTranslation) {
    const codexTarget = CODEX_SOURCE_TO_TARGET[sourceFormat] || FORMATS.OPENAI;
    return createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, codexTarget, provider, reqLogger, toolNameMap, model, connectionId, body, onStreamComplete, apiKey, customToolNames, credentials, onTerminal);
  }

  if (needsTranslation(targetFormat, sourceFormat)) {
    return createSSETransformStreamWithLogger(targetFormat, sourceFormat, provider, reqLogger, toolNameMap, model, connectionId, body, onStreamComplete, apiKey, customToolNames, credentials, onTerminal);
  }

  // The passthrough path has no format translation, so the fingerprint's tool
  // rename map (read -> read_client) has to be handed over explicitly —
  // otherwise the client receives a call to a tool it never declared (#4986).
<<<<<<< HEAD
  return createPassthroughStreamWithLogger(provider, reqLogger, model, connectionId, body, onStreamComplete, apiKey, toolNameMap, targetFormat, sourceFormat);
=======
  return createPassthroughStreamWithLogger(provider, reqLogger, model, connectionId, body, onStreamComplete, apiKey, toolNameMap, onTerminal);
>>>>>>> master
}

/**
 * Handle streaming response — pipe provider SSE through transform stream to client.
 */
<<<<<<< HEAD
export async function handleStreamingResponse({ providerResponse, provider, model, sourceFormat, targetFormat, userAgent, body, reqLogger, toolNameMap, customToolNames, connectionId, apiKey, onRequestSuccess, streamController, onStreamComplete, credentials, reqTag, log }) {
=======
export async function handleStreamingResponse({ providerResponse, provider, model, sourceFormat, targetFormat, userAgent, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, onTerminal, streamDetailId, pxpipe, reqTag, log, credentials }) {
>>>>>>> master
  if (onRequestSuccess) {
    Promise.resolve()
      .then(onRequestSuccess)
      .catch(err => {
        console.error("[ChatCore] onRequestSuccess failed:", err?.message || err);
      });
  }

  // Resolved before the non-SSE early return below so that path also reaches the
  // shared one-shot terminal guard instead of returning with zero writes.
  const onTerminalOutcome = typeof onStreamComplete?.onTerminalOutcome === "function" ? onStreamComplete.onTerminalOutcome : null;

  // When upstream returns HTML/text instead of SSE (e.g. Cloudflare 5xx error
  // page), piping it through the SSE transform stream causes Next.js
  // "failed to pipe response" and crashes the chat router. Read the body,
  // pull a short human-readable message from the <title>, sanitize it, and
  // return a clean JSON error instead. The message is stripped of HTML tags
  // and clamped so untrusted upstream text never reaches the client verbatim
  // (the UI may render error.message as HTML).
  const upstreamContentType = (providerResponse.headers.get('content-type') || '').toLowerCase();
  // Ollama's native streaming protocol is NDJSON, not SSE (verified live:
  // ollama.com/api/chat HTTP 200 application/x-ndjson with healthy token
  // chunks). Only exempt ollama-family providers — other upstreams returning
  // ndjson are still an anomaly and stay blocked like HTML error pages.
  const isOllamaNdjson = upstreamContentType.includes('application/x-ndjson')
    && PROVIDERS[provider]?.format === FORMATS.OLLAMA;
  if (upstreamContentType && !isOllamaNdjson && !upstreamContentType.includes('text/event-stream') && !upstreamContentType.includes('application/json')) {
    const bodyText = await providerResponse.text().catch(() => '');
    const titleMatch = bodyText.match(/<title>([^<]+)<\/title>/i);
    const sanitizedTitle = (titleMatch?.[1] || '').replace(/<[^>]*>/g, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    const shortMsg = sanitizedTitle
      || (bodyText.length < 200 ? bodyText.replace(/<[^>]*>/g, '').trim().slice(0, 160) : `Upstream returned non-SSE response (${upstreamContentType})`);
    const status = providerResponse.status || 502;
    if (log?.errorLine) log.errorLine(reqTag, "✗", `BLOCKED ${status} · ${provider}/${model} · non-SSE (${upstreamContentType})\n    ${shortMsg}`);
    else console.warn(`[STREAM] ${provider} | ${model} | blocked pipe: ${shortMsg} [${status}]`);
    streamController?.handleError?.(new Error(`upstream non-SSE: ${status}`));
    // Persist the single terminal error detail through the same one-shot
    // finalizer used by the success path. The upstream body was never piped
    // through a transform stream, so there is no accumulator snapshot; the
    // sanitized message is the only safe reason conveyed.
    if (onTerminalOutcome) {
      onTerminalOutcome({
        reason: shortMsg,
        content: null,
        thinking: null,
        usage: null,
        ttftAt: null
      });
    }
    return {
      success: false,
      response: new Response(JSON.stringify({ error: { message: `[${status}]: ${shortMsg}` } }), {
        status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      }),
    };
  }

  const transformStream = buildTransformStream({ provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, body, onStreamComplete, onTerminal, apiKey, credentials });

  // Terminal bytes when the stream aborts after HTTP 200 was already sent, so the
  // client sees a real error instead of a silently truncated stream.
  // Responses passthrough keeps its own response.failed shape; every other client
  // format gets the OpenAI error frame + [DONE], or `event: error` for Claude.
  const isResponsesPassthrough = sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat === FORMATS.OPENAI_RESPONSES;
  const onAbortTerminal = isResponsesPassthrough
    ? buildAbortedResponsesTerminalBytes
    : (message) => buildStreamErrorBytes(HTTP_STATUS.GATEWAY_TIMEOUT, message, sourceFormat);
  const stallTimeoutMs = PROVIDERS[provider]?.stallTimeoutMs || STREAM_STALL_TIMEOUT_MS;

  // Terminal RequestDetail is persisted exactly once, at the first terminal
  // outcome: success through onStreamComplete (the transform stream finalizer),
  // or the non-success terminal writer this pipeline invokes for disconnect,
  // stall, read/network error and transform error. The snapshot is read from the
  // transform stream so partial content is preserved on abnormal termination.
  const snapshotTerminal = (reason) => {
    if (!onTerminalOutcome) return;
    let snap = null;
    try { snap = typeof transformStream.snapshot === "function" ? transformStream.snapshot() : null; } catch { snap = null; }
    // Success already claimed the terminal and is only waiting for delivery: the
    // late disconnect/error must not overwrite that outcome with a non-success one.
    if (snap?.terminalEstablished) return;
    onTerminalOutcome({
      reason,
      content: snap?.content,
      thinking: snap?.thinking,
      usage: snap?.usage,
      ttftAt: snap?.ttftAt
    });
  };

  const transformedBody = pipeWithDisconnect(providerResponse, transformStream, streamController, onAbortTerminal, stallTimeoutMs, snapshotTerminal);

  return {
    success: true,
    response: new Response(transformedBody, { headers: { ...SSE_HEADERS, ...upstreamResponseHeaders(providerResponse.headers) } })
  };
}

/**
 * Build onStreamComplete callback for streaming usage tracking.
 */
export function buildOnStreamComplete({ provider, model, connectionId, apiKey, requestStartTime, body, stream, finalBody, translatedBody, clientRawRequest, pxpipe, reqTag, log }) {
  const streamDetailId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

  // Exactly one terminal RequestDetail is persisted per stream, whichever
  // outcome lands first. The guard is shared by the success writer
  // (onStreamComplete) and the non-success terminal writer (onTerminalOutcome),
  // so a disconnect/stall/error can never be followed by a success write and a
  // completed stream can never be overwritten by a later terminal outcome.
  let terminalPersisted = false;

  const finalizeTerminal = ({ status = "success", content, thinking, usage, ttftAt, reason } = {}) => {
    if (terminalPersisted) return false;
    terminalPersisted = true;

    const isError = status !== "success";
    const latency = {
      ttft: ttftAt ? ttftAt - requestStartTime : Date.now() - requestStartTime,
      total: Date.now() - requestStartTime
    };
    const safeContent = content || (isError ? "[Stream interrupted]" : "[Empty streaming response]");
    const safeThinking = thinking || null;
    const response = { content: safeContent, thinking: safeThinking, type: "streaming" };
    if (isError) response.error = String(reason || "stream_error").replace(/\s+/g, " ").slice(0, 160);

    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency,
      tokens: canonicalizeUsage(usage) || { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      providerResponse: safeContent,
      response,
      pxpipe,
      status: isError ? "error" : "success"
    }), { id: streamDetailId }).catch(err => {
      console.error("[RequestDetail] Failed to save streaming request:", err.message);
    });

    return true;
  };

  const onStreamComplete = (contentObj, usage, ttftAt) => {
    const persisted = finalizeTerminal({
      status: "success",
      content: contentObj?.content,
      thinking: contentObj?.thinking,
      usage,
      ttftAt
    });
    if (!persisted) return;

    const latency = {
      ttft: ttftAt ? ttftAt - requestStartTime : Date.now() - requestStartTime,
      total: Date.now() - requestStartTime
    };

    // Persist stream usage to DB (no console line; the "📊 done" line below is authoritative)
    saveUsageStats({ provider, model, tokens: usage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, label: "STREAM USAGE", silent: true });
    if (log?.line) log.line(reqTag, "📊", formatDoneLine({ usage, latency }));
  };

  // Non-success terminal writer, consumed by the streaming pipeline for
  // disconnect/stall/read-error/transform-error outcomes. Carried on the
  // onStreamComplete function object so the single callback the pipeline
  // already receives is enough to reach the shared one-shot guard.
  onStreamComplete.onTerminalOutcome = (outcome) => finalizeTerminal({ status: "error", ...outcome });

  return { onStreamComplete, streamDetailId };
}
