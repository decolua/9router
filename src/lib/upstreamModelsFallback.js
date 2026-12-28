// Sequential fallback adapter for discovering upstream models across unknown
// OpenAI-compatible, GenAI OpenAI-compatible, Anthropic native, and GenAI native
// endpoints within a bounded time budget, with protocol & result caching.

const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const protocolCache = new Map(); // normalizedBase -> { protocol, expiresAt }
const modelsCache = new Map(); // cacheKey -> { data, protocol, expiresAt }

function normalizeBaseUrl(rawUrl) {
  let base = String(rawUrl || "").trim().replace(/\/+$/, "");
  base = base.replace(/\/(v1beta|v1)$/i, "");
  return base.replace(/\/+$/, "");
}

function normalizeEntry(id, ownedBy, providerPrefix) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;
  const finalId = providerPrefix && !cleanId.startsWith(`${providerPrefix}/`)
    ? `${providerPrefix}/${cleanId}`
    : cleanId;
  return {
    id: finalId,
    object: "model",
    created: Math.floor(Date.now() / 1000),
    owned_by: ownedBy || providerPrefix || "upstream",
  };
}

function buildCandidates(base, apiKey, providerPrefix) {
  return [
    {
      name: "openai-compat",
      url: `${base}/v1/models`,
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      parse: (body) =>
        (Array.isArray(body?.data) ? body.data : [])
          .map((m) => normalizeEntry(m?.id, m?.owned_by || "openai", providerPrefix))
          .filter(Boolean),
    },
    {
      name: "genai-openai-compat",
      url: `${base}/v1beta/openai/models`,
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      parse: (body) =>
        (Array.isArray(body?.data) ? body.data : [])
          .map((m) => normalizeEntry(m?.id, m?.owned_by || "google", providerPrefix))
          .filter(Boolean),
    },
    {
      name: "anthropic-native",
      url: `${base}/v1/models`,
      headers: {
        ...(apiKey ? { "x-api-key": apiKey } : {}),
        "anthropic-version": "2023-06-01",
      },
      parse: (body) =>
        (Array.isArray(body?.data) ? body.data : [])
          .filter((m) => !m?.lifecycle || m.lifecycle === "active")
          .map((m) => normalizeEntry(m?.id, "anthropic", providerPrefix))
          .filter(Boolean),
    },
    {
      name: "genai-native",
      url: `${base}/v1beta/models`,
      headers: apiKey ? { "x-goog-api-key": apiKey } : {},
      parse: (body) =>
        (Array.isArray(body?.models) ? body.models : [])
          .filter((m) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"))
          .map((m) => {
            const rawId = String(m?.name || "").replace(/^models\//, "");
            return normalizeEntry(rawId, "google", providerPrefix);
          })
          .filter(Boolean),
    },
  ];
}

export async function fetchUpstreamModelsWithFallback({
  baseUrl,
  apiKey = "",
  providerPrefix = "",
  totalBudgetMs = 8000,
  perAttemptMs = 2500,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
} = {}) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) {
    return { object: "list", data: [], protocol: null, source: "fallback-static" };
  }

  const cacheKey = `${base}|${providerPrefix}`;
  const now = Date.now();
  const cached = modelsCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return {
      object: "list",
      data: cached.data,
      protocol: cached.protocol,
      source: "cache",
    };
  }

  const candidates = buildCandidates(base, apiKey, providerPrefix);
  const protoHit = protocolCache.get(base);
  if (protoHit && protoHit.expiresAt > now) {
    candidates.sort((a, b) => (a.name === protoHit.protocol ? -1 : b.name === protoHit.protocol ? 1 : 0));
  }

  const deadline = Date.now() + totalBudgetMs;
  for (const step of candidates) {
    const remaining = deadline - Date.now();
    if (remaining <= 200) break;

    const timeoutMs = Math.min(perAttemptMs, remaining);
    try {
      const res = await fetch(step.url, {
        method: "GET",
        headers: step.headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const body = await res.json();
      const data = step.parse(body);
      if (data.length > 0) {
        const expiresAt = Date.now() + cacheTtlMs;
        protocolCache.set(base, { protocol: step.name, expiresAt });
        modelsCache.set(cacheKey, { data, protocol: step.name, expiresAt });
        return {
          object: "list",
          data,
          protocol: step.name,
          source: "live",
        };
      }
    } catch {
      // Try next protocol candidate
    }
  }

  if (cached?.data?.length) {
    return {
      object: "list",
      data: cached.data,
      protocol: cached.protocol,
      source: "stale-cache",
    };
  }

  return {
    object: "list",
    data: [],
    protocol: null,
    source: "fallback-static",
  };
}
