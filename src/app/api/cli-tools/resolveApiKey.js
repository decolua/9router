/**
 * Resolves the API key to write into a CLI tool config.
 *
 * CLI tool cards send an empty string when no key is explicitly selected
 * (e.g. the existing config already has a provider block but the frontend
 * can't read the stored Authorization header back). The routes previously
 * fell back to the literal placeholder "sk_9router", which causes 401
 * "Invalid API key" for any deployment with requireApiKey=true (#4399).
 *
 * Resolution order:
 *   1. The key supplied by the caller (non-empty string).
 *   2. The first active key in the dashboard's apiKeys table.
 *   3. Empty string — the route writes no Authorization header value,
 *      which is fine for requireApiKey=false deployments.
 *
 * The placeholder "sk_9router" is NEVER written; it was never a real key.
 */

import { getApiKeys, getApiKeyByKey } from "@/lib/db/index.js";

// Match dashboard keys by ID, never by a potentially ambiguous masked suffix.
export async function describeCliKey(key) {
  if (typeof key !== "string" || !key.trim() || key === "sk_9router" || key === "your_api_key") return null;
  const entry = await getApiKeyByKey(key);
  return { id: entry?.id ?? null, masked: key.length > 12 ? `••••${key.slice(-4)}` : "••••" };
}

// A key kept on the server must not be redirected to a different endpoint.
export function sameCliEndpoint(current, next) {
  const normalize = (url) => typeof url === "string" ? url.replace(/\/+$/, "").replace(/\/v1$/, "") : "";
  return !!normalize(current) && normalize(current) === normalize(next);
}

/**
 * @param {string|null|undefined} callerKey  Key sent by the frontend.
 * @returns {Promise<string>}
 */
export async function resolveCliApiKey(callerKey) {
  if (callerKey && callerKey.trim() && callerKey.trim() !== "sk_9router") {
    return callerKey.trim();
  }
  try {
    const keys = await getApiKeys();
    const active = keys.find((k) => k.isActive);
    return active?.key || "";
  } catch {
    return "";
  }
}