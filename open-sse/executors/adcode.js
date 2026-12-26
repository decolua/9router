import crypto from "node:crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { getRecipe } from "../recipe/adcodeRecipe.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { mapEffortToSupportedLevel } from "../translator/concerns/thinkingUnified.js";

/**
 * ADCode / Tagflow native executor (ADCode 3.1.0 gateway).
 *
 * Authentication uses Firebase Auth tokens minted via GitHub Device Flow OAuth.
 * Refresh tokens are exchanged on demand with bounded in-memory caching and
 * per-token in-flight deduplication so multi-account traffic never leaks memory
 * or clobbers a shared disk cache.
 */

const RECIPE = getRecipe();
export const ADCODE_API_ORIGIN = RECIPE.website || "https://adcode.bluethenics.com";
export const ADCODE_CHAT_URL = RECIPE.chatUrl || `${ADCODE_API_ORIGIN}/v1/ai/tagflow/chat/completions`;
export const ADCODE_USAGE_URL = RECIPE.usageUrl || `${ADCODE_API_ORIGIN}/v1/ai/tagflow/usage`;
export const ADCODE_CONFIG_URL = `${ADCODE_API_ORIGIN}/v1/ai/tagflow/config`;
export const ADCODE_USER_AGENT = RECIPE.ua || "ADCode/3.1.0";

const DEFAULT_RECIPE_HEADERS = {
  "x-adcode-ai-source": "agent",
  "x-adcode-paid-credits": "0",
  "x-adcode-ai-persona": "coding-assistant",
  "x-adcode-platform": "win32",
};

const DEFAULT_FB_KEY = Buffer.from(
  "QUl6YVN5QVRaelg1RncySGpSMzRWeEIzVVFXVG1sanByQTV1WHFF",
  "base64",
).toString("utf-8");

export function getAdcodeFirebaseKey() {
  return (process.env.ADCODE_FB_KEY || process.env.ADCODE_FIREBASE_API_KEY || "").trim() || DEFAULT_FB_KEY;
}

const FB_REFRESH_BASE = "https://securetoken.googleapis.com/v1/token";
const TOKEN_REFRESH_TIMEOUT_MS = 15_000;
const TOKEN_SKEW_MS = 60_000;
const MAX_TOKEN_CACHE_ENTRIES = 256;

// Bounded per-refreshToken cache: sha256(refreshToken).slice(0,16) -> { idToken, refreshToken, expiresAt, touchedAt }
const tokenCache = new Map();
// Single-flight refresh dedupe map keyed by cacheKey; always cleared in .finally().
const inflightRefresh = new Map();

// ADCode gateway rejects sampling knobs with 400 "Send a supported chat request."
const UNSUPPORTED_PARAMS = [
  "temperature", "top_p", "top_k", "presence_penalty", "frequency_penalty",
  "repetition_penalty", "min_p", "seed", "logit_bias", "logprobs", "top_logprobs",
  "response_format", "parallel_tool_calls", "n", "stop",
];

export function sanitizeAdcodePayload(body, model = body?.model) {
  if (!body || typeof body !== "object") return {};
  const out = { ...body };
  for (const k of UNSUPPORTED_PARAMS) delete out[k];
  for (const k of Object.keys(out)) {
    if (k.startsWith("_")) delete out[k];
  }
  // Empty tools array triggers 502 upstream refusal.
  if (Array.isArray(out.tools) && out.tools.length === 0) delete out.tools;
  if (typeof out.reasoning_effort === "string") {
    const effort = out.reasoning_effort.trim().toLowerCase();
    if (!effort) {
      delete out.reasoning_effort;
    } else {
      const supportedLevels = getThinkingLevels("adcode", model || "");
      const mapped = supportedLevels?.length
        ? mapEffortToSupportedLevel(effort, supportedLevels)
        : effort;
      if (mapped) out.reasoning_effort = mapped;
      else delete out.reasoning_effort;
    }
  }
  return out;
}

function hashKey(refreshToken) {
  return crypto.createHash("sha256").update(refreshToken).digest("hex").slice(0, 16);
}

function pruneTokenCache(now = Date.now()) {
  for (const [key, entry] of tokenCache) {
    if (!entry || now >= entry.expiresAt) tokenCache.delete(key);
  }
  while (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    const oldestKey = tokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    tokenCache.delete(oldestKey);
  }
}

export function clearAdcodeTokenCache() {
  tokenCache.clear();
  inflightRefresh.clear();
}

export function parseAdcodeIdentity(credentials) {
  if (!credentials || typeof credentials !== "object") return null;
  const psdRefresh = typeof credentials.providerSpecificData?.refreshToken === "string"
    ? credentials.providerSpecificData.refreshToken.trim()
    : "";
  if (psdRefresh) return { refreshToken: psdRefresh };

  const directRefresh = typeof credentials.refreshToken === "string" ? credentials.refreshToken.trim() : "";
  if (directRefresh) return { refreshToken: directRefresh };

  const cookie = typeof credentials.cookie === "string" ? credentials.cookie : "";
  if (cookie.includes("refreshToken=")) {
    try {
      const rt = decodeURIComponent(cookie.split("refreshToken=")[1].split(";")[0]).trim();
      if (rt) return { refreshToken: rt };
    } catch { /* ignore malformed cookie */ }
  }
  if (cookie.includes("idToken=")) {
    try {
      const idt = decodeURIComponent(cookie.split("idToken=")[1].split(";")[0]).trim();
      if (idt) return { idToken: idt };
    } catch { /* ignore malformed cookie */ }
  }

  const raw = String(credentials.apiKey || credentials.accessToken || credentials.token || "").trim();
  if (!raw) return null;
  if (raw.startsWith("eyJ")) return { idToken: raw };
  return { refreshToken: raw };
}

function composeSignal(callerSignal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("ADCode request timed out")), timeoutMs);
  timer.unref?.();

  let onAbort = null;
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      onAbort = () => controller.abort(callerSignal.reason);
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal && onAbort) callerSignal.removeEventListener("abort", onAbort);
    },
  };
}

async function fetchFreshIdToken(refreshToken, proxyOptions, callerSignal = null) {
  const { signal, cleanup } = composeSignal(callerSignal, TOKEN_REFRESH_TIMEOUT_MS);
  try {
    const res = await proxyAwareFetch(
      `${FB_REFRESH_BASE}?key=${encodeURIComponent(getAdcodeFirebaseKey())}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
        signal,
      },
      proxyOptions,
    );
    const text = await res.text().catch(() => "");
    let json = null;
    try {
      json = JSON.parse(text);
    } catch { /* handled below */ }
    if (res.status !== 200 || !json?.id_token) {
      throw new Error(`ADCode token refresh failed (${res.status}): ${text.slice(0, 160)}`);
    }
    const ttlMs = Math.max(60_000, Number(json.expires_in || 3600) * 1000) - TOKEN_SKEW_MS;
    return {
      idToken: json.id_token,
      refreshToken: json.refresh_token || refreshToken,
      expiresAt: Date.now() + ttlMs,
    };
  } finally {
    cleanup();
  }
}

export async function resolveAdcodeIdToken(credentials, proxyOptions = null, { forceRefresh = false, signal = null } = {}) {
  const ident = parseAdcodeIdentity(credentials);
  if (!ident) {
    throw new Error("ADCode connection has no valid refresh token. Please sign in via ADCode GitHub OAuth.");
  }
  if (!ident.refreshToken) {
    return ident.idToken;
  }

  const key = hashKey(ident.refreshToken);
  if (forceRefresh) {
    tokenCache.delete(key);
  } else {
    const cached = tokenCache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      // Refresh LRU position without growing the map.
      tokenCache.delete(key);
      tokenCache.set(key, cached);
      return cached.idToken;
    }
  }

  let pending = inflightRefresh.get(key);
  if (!pending) {
    pending = fetchFreshIdToken(ident.refreshToken, proxyOptions, signal)
      .then((entry) => {
        pruneTokenCache();
        tokenCache.set(key, entry);
        return entry.idToken;
      })
      .finally(() => {
        inflightRefresh.delete(key);
      });
    inflightRefresh.set(key, pending);
  }
  return pending;
}

export function buildAdcodeGatewayHeaders(idToken) {
  return {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
    authorization: `Bearer ${idToken}`,
    "user-agent": ADCODE_USER_AGENT,
    ...DEFAULT_RECIPE_HEADERS,
    ...(RECIPE.headers && typeof RECIPE.headers === "object" ? RECIPE.headers : null),
  };
}

export function buildAdcodeUsageHeaders(idToken) {
  return {
    authorization: `Bearer ${idToken}`,
    accept: "application/json",
    "user-agent": ADCODE_USER_AGENT,
  };
}

export class AdcodeExecutor extends BaseExecutor {
  constructor() {
    super("adcode", PROVIDERS["adcode"] || { id: "adcode", format: "openai", baseUrl: ADCODE_CHAT_URL });
  }

  buildUrl() {
    return ADCODE_CHAT_URL;
  }

  async execute({ model, body, stream, credentials, signal, log: reqLog, proxyOptions = null }) {
    let token = await resolveAdcodeIdToken(credentials, proxyOptions, { signal });
    const payload = { ...sanitizeAdcodePayload(body, model), model };
    payload.stream = typeof stream === "boolean" ? stream : (payload.stream ?? true);

    const send = (tk) =>
      proxyAwareFetch(
        ADCODE_CHAT_URL,
        {
          method: "POST",
          headers: buildAdcodeGatewayHeaders(tk),
          body: JSON.stringify(payload),
          signal,
        },
        proxyOptions,
      );

    reqLog?.debug?.("FETCH", `ADCODE -> ${ADCODE_CHAT_URL} | model=${model}`);
    let response = await send(token);

    if (response.status === 401) {
      const peek = await response.clone().text().catch(() => "");
      if (/expired|bad-token|missing-token|invalid/i.test(peek)) {
        const ident = parseAdcodeIdentity(credentials);
        if (ident?.refreshToken) {
          reqLog?.debug?.("RETRY", "ADCODE idToken expired/rejected -> refreshing once");
          await response.body?.cancel?.().catch(() => {});
          token = await resolveAdcodeIdToken(credentials, proxyOptions, { forceRefresh: true, signal });
          response = await send(token);
        }
      }
    }

    return { response, url: ADCODE_CHAT_URL, headers: {}, transformedBody: payload };
  }

  async getUsage(credentials, proxyOptions = null) {
    const token = await resolveAdcodeIdToken(credentials, proxyOptions);
    const { signal, cleanup } = composeSignal(null, 10_000);
    try {
      const res = await proxyAwareFetch(
        ADCODE_USAGE_URL,
        {
          method: "GET",
          headers: buildAdcodeUsageHeaders(token),
          signal,
        },
        proxyOptions,
      );
      return await res.json();
    } finally {
      cleanup();
    }
  }
}

export default AdcodeExecutor;
