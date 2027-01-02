import { ROUTE_HEADERS_ENABLED } from "../config/runtimeConfig.js";

const FORWARDED = new Set(["retry-after", "x-should-retry"]);
const FORWARDED_PREFIX = "anthropic-ratelimit-";

export function upstreamResponseHeaders(headers) {
  const out = {};
  if (typeof headers?.forEach !== "function") return out;
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (FORWARDED.has(key) || key.startsWith(FORWARDED_PREFIX)) out[key] = value;
  });
  return out;
}

/**
 * Build x-9router-* route info headers for a completed request.
 * Returns an empty object when NINEROUTER_ROUTE_HEADERS=0|false.
 * @param {string} provider  - Provider ID (e.g. "gh")
 * @param {string} model     - Upstream model ID (e.g. "gpt-5.6")
 * @param {string} [combo]   - Combo name, only when a combo resolved the request
 * @param {number} [attempts]- Seats/accounts tried (≥1)
 */
export function routeResponseHeaders(provider, model, combo, attempts) {
  if (!ROUTE_HEADERS_ENABLED) return {};
  const out = {};
  if (provider) out["x-9router-provider"] = String(provider);
  if (model) out["x-9router-model"] = String(model);
  if (combo) out["x-9router-combo"] = String(combo);
  if (attempts != null && attempts >= 1) out["x-9router-attempts"] = String(attempts);
  return out;
}

/**
 * Merge extra headers into a Response, preserving the response object when its
 * headers are mutable (constructed Responses). Falls back to cloning the
 * Response when the headers are immutable (e.g. a Response returned by fetch).
 * Only in the clone fallback is the original body stream moved.
 */
export function withResponseHeaders(original, extraHeaders) {
  const entries = Object.entries(extraHeaders || {});
  if (entries.length === 0) return original;
  try {
    for (const [key, value] of entries) original.headers.set(key, value);
    return original;
  } catch {
    const merged = {};
    if (original.headers) original.headers.forEach((v, k) => { merged[k] = v; });
    Object.assign(merged, extraHeaders);
    return new Response(original.body, { status: original.status, statusText: original.statusText, headers: merged });
  }
}
