// EdgeOne AI Gateway (Tencent Cloud) exposes an OpenAI-compatible chat API at
// https://ai-gateway.edgeone.link/v1 but does not implement GET /models — the
// gateway answers 404 "Invalid request path" for it. Both validation paths
// (Add-Provider validate and connection test) probe /models first, so valid
// keys were reported as "Invalid API key". These helpers scope a minimal chat
// completion fallback to that host only, leaving every other provider's
// validation behavior untouched.
export const EDGEONE_GATEWAY_HOST = "ai-gateway.edgeone.link";
export const EDGEONE_PROBE_MODEL = "@makers/deepseek-flash";

export function isEdgeOneGatewayHost(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl) return false;
  try {
    return new URL(baseUrl).hostname === EDGEONE_GATEWAY_HOST;
  } catch {
    return false;
  }
}

export function createEdgeOneChatProbe(baseUrl, apiKey) {
  const normalized = String(baseUrl || "").trim().replace(/\/$/, "");
  return {
    url: `${normalized}/chat/completions`,
    options: {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: EDGEONE_PROBE_MODEL,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
    },
  };
}

// 401/403 are definitive auth failures; anything else (200 echoed completion,
// 400 unknown model, 429 rate limit) proves the key itself was accepted.
export function isEdgeOneProbeAccepted(status) {
  return status !== 401 && status !== 403;
}
