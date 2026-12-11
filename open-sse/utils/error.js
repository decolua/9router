import { ERROR_TYPES, DEFAULT_ERROR_MESSAGES } from "../config/errorConfig.js";

/**
 * Build OpenAI-compatible error response body
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {object} Error response object
 */
export function buildErrorBody(statusCode, message) {
  const errorInfo = ERROR_TYPES[statusCode] || 
    (statusCode >= 500 
      ? { type: "server_error", code: "internal_server_error" }
      : { type: "invalid_request_error", code: "" });

  return {
    error: {
      message: message || DEFAULT_ERROR_MESSAGES[statusCode] || "An error occurred",
      type: errorInfo.type,
      code: errorInfo.code
    }
  };
}

/**
 * Create error Response object (for non-streaming)
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {Response} HTTP Response object
 */
export function errorResponse(statusCode, message, extraHeaders = null) {
  return new Response(JSON.stringify(buildErrorBody(statusCode, message)), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders
    }
  });
}

/**
 * Write error to SSE stream (for streaming)
 * @param {WritableStreamDefaultWriter} writer - Stream writer
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 */
export async function writeStreamError(writer, statusCode, message) {
  const errorBody = buildErrorBody(statusCode, message);
  const encoder = new TextEncoder();
  await writer.write(encoder.encode(`data: ${JSON.stringify(errorBody)}\n\n`));
}

function parseDurationMs(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const full = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i;
  const match = trimmed.match(full);
  if (!match || !match.slice(1).some(Boolean)) return null;
  const totalMs =
    (Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)) * 1000 +
    Number(match[4] || 0);
  return Number.isFinite(totalMs) && totalMs > 0 ? Math.ceil(totalMs) : null;
}

function parseEpochOrDateMs(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    // Unix epoch seconds vs milliseconds
    return num >= 1e12 ? Math.round(num) : Math.round(num * 1000);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseDeltaOrResetMs(raw, now = Date.now(), allowEpoch = false) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    if (allowEpoch && num >= 1e9) {
      return num >= 1e12 ? Math.round(num) : Math.round(num * 1000);
    }
    return now + Math.ceil(num * 1000);
  }
  const durationMs = parseDurationMs(trimmed);
  if (durationMs) return now + durationMs;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parse a standard HTTP Retry-After header value (delta-seconds or HTTP-date)
 * into an epoch timestamp in milliseconds, or null when missing/invalid.
 * @param {string|null|undefined} raw
 * @param {number} [now]
 * @returns {number|null}
 */
export function parseRetryAfterHeaderMs(raw, now = Date.now()) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (!Number.isFinite(sec) || sec <= 0) return null;
    return now + Math.ceil(sec * 1000);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Extract an exact rate-limit reset timestamp (ms epoch) from upstream HTTP headers.
 * Prefers Anthropic's unified reset timestamp (exact epoch, no latency drift), then
 * standard Retry-After, then x-ratelimit-reset-after / x-ratelimit-reset, then
 * exhausted Anthropic per-dimension reset headers.
 * @param {Headers|null|undefined} headers
 * @param {number} [now]
 * @returns {number|null}
 */
export function parseRateLimitResetMs(headers, now = Date.now()) {
  if (typeof headers?.get !== "function") return null;

  const unifiedReset = parseEpochOrDateMs(headers.get("anthropic-ratelimit-unified-reset"));
  if (unifiedReset && unifiedReset > now) return unifiedReset;

  const retryAfter = parseRetryAfterHeaderMs(headers.get("retry-after"), now);
  if (retryAfter && retryAfter > now) return retryAfter;

  const resetAfter = parseDeltaOrResetMs(headers.get("x-ratelimit-reset-after"), now, false);
  if (resetAfter && resetAfter > now) return resetAfter;

  const rateLimitReset = parseDeltaOrResetMs(headers.get("x-ratelimit-reset"), now, true);
  if (rateLimitReset && rateLimitReset > now) return rateLimitReset;

  for (const dim of ["requests", "tokens", "input-tokens", "output-tokens"]) {
    if (headers.get(`anthropic-ratelimit-${dim}-remaining`) === "0") {
      const dimReset = parseEpochOrDateMs(headers.get(`anthropic-ratelimit-${dim}-reset`));
      if (dimReset && dimReset > now) return dimReset;
    }
  }

  return null;
}

/**
 * Parse upstream provider error response
 * @param {Response} response - Fetch response from provider
 * @param {object} [executor] - Optional executor with parseError() override for provider-specific parsing
 * @returns {Promise<{statusCode: number, message: string, resetsAtMs?: number}>}
 */
export async function parseUpstreamError(response, executor = null) {
  let bodyText = "";
  try {
    bodyText = await response.text();
  } catch {
    bodyText = "";
  }

  // Let executor-specific parser extract provider-specific fields (e.g. codex resetsAtMs)
  if (executor && typeof executor.parseError === "function") {
    try {
      const parsed = executor.parseError(response, bodyText);
      if (parsed && typeof parsed === "object") {
        const statusCode = parsed.status || response.status;
        const msg = parsed.message || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;
        const resetsAtMs = parsed.resetsAtMs ?? ((statusCode === 429 || statusCode === 503) ? parseRateLimitResetMs(response.headers) : null);
        return { statusCode, message: msg, ...(resetsAtMs ? { resetsAtMs } : {}) };
      }
    } catch { /* fall through to default parsing */ }
  }

  let message = "";
  try {
    const json = JSON.parse(bodyText);
    message = json.error?.message || json.message || json.error || bodyText;
  } catch {
    message = bodyText;
  }

  const messageStr = typeof message === "string" ? message : JSON.stringify(message);
  const finalMessage = messageStr || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;
  const resetsAtMs = (response.status === 429 || response.status === 503)
    ? parseRateLimitResetMs(response.headers)
    : null;

  return { statusCode: response.status, message: finalMessage, ...(resetsAtMs ? { resetsAtMs } : {}) };
}

/**
 * Create error result for chatCore handler
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @param {number} [resetsAtMs] - Optional precise cooldown expiry (ms epoch) for provider-specific quota errors
 * @returns {{ success: false, status: number, error: string, response: Response, resetsAtMs?: number }}
 */
export function createErrorResult(statusCode, message, resetsAtMs, extraHeaders = null) {
  return {
    success: false,
    status: statusCode,
    error: message,
    resetsAtMs,
    response: errorResponse(statusCode, message, extraHeaders)
  };
}

/**
 * Create unavailable response when all accounts are rate limited
 * @param {number} statusCode - Original error status code
 * @param {string} message - Error message (without retry info)
 * @param {string} retryAfter - ISO timestamp when earliest account becomes available
 * @param {string} retryAfterHuman - Human-readable retry info e.g. "reset after 30s"
 * @returns {Response}
 */
export function unavailableResponse(statusCode, message, retryAfter, retryAfterHuman, extraHeaders = null) {
  const retryAfterSec = Math.max(Math.ceil((new Date(retryAfter).getTime() - Date.now()) / 1000), 1);
  const msg = `${message} (${retryAfterHuman})`;
  return new Response(
    JSON.stringify(buildErrorBody(statusCode, msg)),
    {
      status: statusCode,
      headers: {
        ...(statusCode === 429 ? { "x-should-retry": "false" } : {}),
        ...extraHeaders,
        "Content-Type": "application/json",
        // Intentionally mis-cased to prevent duplicate headers
        "retry-after": String(retryAfterSec)
      }
    }
  );
}

/**
 * Format provider error with context
 * @param {Error} error - Original error
 * @param {string} provider - Provider name
 * @param {string} model - Model name
 * @param {number|string} statusCode - HTTP status code or error code
 * @returns {string} Formatted error message
 */
export function formatProviderError(error, provider, model, statusCode) {
  const code = statusCode || error.code || "FETCH_FAILED";
  const message = error.message || "Unknown error";
  // Expose low-level cause (e.g. UND_ERR_SOCKET, ECONNRESET, ETIMEDOUT) for diagnosing fetch failures
  const causeCode = error.cause?.code;
  const causeMsg = error.cause?.message;
  const causeStr = causeCode || causeMsg ? ` (cause: ${[causeCode, causeMsg].filter(Boolean).join(": ")})` : "";
  return `[${code}]: ${message}${causeStr}`;
}
