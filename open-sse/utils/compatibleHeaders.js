/**
 * Shared helpers for custom compatible provider nodes (`openai-compatible-*`,
 * `anthropic-compatible-*`, `custom-embedding-*`).
 *
 * Mirrors the custom header behavior added to `open-sse/executors/default.js`
 * so non-chat endpoints (embeddings, systemone, decisions, rerank) also send
 * user-configured headers such as `CF-Access-Client-Id` / `CF-Access-Client-Secret`.
 */

const COMPATIBLE_PREFIXES = [
  "openai-compatible-",
  "anthropic-compatible-",
  "custom-embedding-",
];

/**
 * Returns true when `provider` is a user-defined compatible node id.
 */
export function isCompatibleNodeProvider(provider) {
  return typeof provider === "string" && COMPATIBLE_PREFIXES.some((p) => provider.startsWith(p));
}

/**
 * Merge `credentials.providerSpecificData.customHeaders` into `headers` in place
 * (and return `headers`) for compatible provider nodes.
 */
export function mergeCustomHeaders(headers, provider, credentials) {
  if (!isCompatibleNodeProvider(provider)) return headers;
  const customHeaders = credentials?.providerSpecificData?.customHeaders;
  if (!customHeaders || typeof customHeaders !== "object" || Array.isArray(customHeaders)) {
    return headers;
  }
  for (const [k, v] of Object.entries(customHeaders)) {
    const headerKey = String(k).trim();
    if (!headerKey) continue;
    headers[headerKey] = v == null ? "" : String(v);
  }
  return headers;
}

/**
 * Normalize a compatible node `baseUrl` and join it with `endpointPath`
 * (e.g. `"/systemone"`, `"/decisions"`, `"/rerank"`, `"/embeddings"`).
 *
 * Handles:
 * - trailing slashes (`https://litellm.metadeh.com/v1/` → `.../v1/decisions`)
 * - full endpoint already included (`.../v1/decisions` → unchanged)
 * - bare origin (`https://litellm.metadeh.com` → `.../v1/decisions`)
 * - custom versioned base (`https://host/compatible-mode/v1` → `.../compatible-mode/v1/decisions`)
 */
export function buildCompatibleEndpointUrl(rawBaseUrl, endpointPath) {
  const trimmed = typeof rawBaseUrl === "string" ? rawBaseUrl.trim().replace(/\/+$/, "") : "";
  if (!trimmed) return null;
  const path = endpointPath.startsWith("/") ? endpointPath.replace(/\/+$/, "") : `/${endpointPath.replace(/\/+$/, "")}`;
  if (trimmed.endsWith(path)) return trimmed;

  // Bare origin (no path segment after host) → assume OpenAI-compatible `/v1` prefix
  try {
    const parsed = new URL(trimmed);
    if (!parsed.pathname || parsed.pathname === "/") {
      return `${trimmed}/v1${path}`;
    }
  } catch {
    // Non-URL fallback: join directly below
  }
  return `${trimmed}${path}`;
}
