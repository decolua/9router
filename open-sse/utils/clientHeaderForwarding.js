/**
 * Helpers for forwarding incoming client headers to upstream providers
 * when `providerOverrides.forwardClientHeaders` is enabled.
 */

export const EXCLUDED_FORWARD_HEADERS = new Set([
  // Hop-by-hop & framing
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-type",
  "accept-encoding",
  // Auth & proxy-injected identity
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
]);

export const EXCLUDED_FORWARD_PREFIXES = ["x-9router-", "x-relay-"];

/**
 * Set a header on a plain object while removing any existing key that matches case-insensitively.
 */
export function setHeaderCaseInsensitive(headers, name, value) {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
  headers[name] = value;
  return headers;
}

/**
 * Extract safe, forwardable client headers from raw incoming headers.
 * Strips hop-by-hop, framing, local auth, proxy-forwarded, CRLF-tainted, and 9router-internal headers.
 */
export function extractForwardableClientHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
    return {};
  }

  const connectionTokens = new Set();
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.toLowerCase() === "connection" && typeof v === "string") {
      for (const token of v.split(",")) {
        const cleaned = token.trim().toLowerCase();
        if (cleaned) connectionTokens.add(cleaned);
      }
    }
  }

  const out = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (typeof value !== "string" || value === "" || /[\r\n]/.test(value)) {
      continue;
    }
    const lower = name.toLowerCase();
    if (EXCLUDED_FORWARD_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    if (EXCLUDED_FORWARD_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      continue;
    }
    out[name] = value;
  }
  return out;
}

/**
 * Apply per-provider header overrides on top of `buildHeaders()` output.
 * Precedence (lowest -> highest): buildHeaders() -> forwarded client headers -> static providerOverrides.headers.
 */
export function applyProviderHeaderOverrides(headers, rawHeaders, providerOverrides) {
  if (!headers || typeof headers !== "object") return headers;

  if (providerOverrides?.forwardClientHeaders === true) {
    const forwarded = extractForwardableClientHeaders(rawHeaders);
    for (const [name, value] of Object.entries(forwarded)) {
      setHeaderCaseInsensitive(headers, name, value);
    }
  }

  if (providerOverrides?.headers && typeof providerOverrides.headers === "object") {
    for (const [name, value] of Object.entries(providerOverrides.headers)) {
      setHeaderCaseInsensitive(headers, name, value);
    }
  }

  return headers;
}
