// Pure HTTP protocol helpers, Sentinel PoW solver, cookie rotation,
// live catalog normalization, and delta_encoding v1 SSE parser for ChatGPT Web.

import crypto from "node:crypto";
import {
  buildToolInstructions,
  buildToolReminder,
  extractText,
  hasTools,
  renderToolTranscript,
  selectableTools,
} from "./webCookieToolBridge.js";

export const CHATGPT_ORIGIN = "https://chatgpt.com";
export const CHATGPT_SESSION_URL = `${CHATGPT_ORIGIN}/api/auth/session`;
export const CHATGPT_MODELS_URL = `${CHATGPT_ORIGIN}/backend-api/models`;
export const CHATGPT_SENTINEL_URL = `${CHATGPT_ORIGIN}/backend-api/sentinel/chat-requirements`;
export const CHATGPT_CONVERSATION_URL = `${CHATGPT_ORIGIN}/backend-api/f/conversation`;

export const CHATGPT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";
export const CHATGPT_SEC_CH_UA =
  '"Not(A:Brand";v="99", "Google Chrome";v="133", "Chromium";v="133"';

export const CHATGPT_INSTANT_CONTEXT_LIMIT = 41_000;
export const CHATGPT_REASONING_CONTEXT_LIMIT = 45_000;
export const CHATGPT_PRO_CONTEXT_LIMIT = 111_001;
export const MAX_CHATGPT_WEB_PROMPT = 400_000;

export const CHATGPT_PLANS = Object.freeze({
  free: "ChatGPT Free",
  go: "ChatGPT Go",
  plus: "ChatGPT Plus",
  pro: "ChatGPT Pro",
  prolite: "ChatGPT Pro (prolite)",
  team: "ChatGPT Team",
  business: "ChatGPT Business",
  enterprise: "ChatGPT Enterprise",
  edu: "ChatGPT Edu",
});

const SESSION_COOKIE_RE = /^(?:__Secure-)?next-auth\.session-token(?:\.\d+)?$/;
const MODEL_REASONING_EFFORT_MAP = Object.freeze({
  "gpt-6-instant": "low",
  "gpt-6": "medium",
  "gpt-6-thinking": "high",
  "gpt-6-sol": "high",
  "gpt-6-pro": "high",
  "gpt-5-6": "medium",
  "gpt-5-6-thinking": "high",
  "gpt-5-5-instant": "low",
  "gpt-5-5-thinking": "high",
});

const MODEL_ALIAS_MAP = Object.freeze({
  "gpt-6-sol": "gpt-6-thinking",
});

function deterministicUuid(seedText) {
  const bytes = crypto.createHash("sha256").update(String(seedText || "")).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function cookieCacheKey(credential, connectionId = "") {
  const hash = crypto
    .createHash("sha256")
    .update(String(credential || "").trim())
    .digest("hex")
    .slice(0, 20);
  return connectionId ? `${String(connectionId)}:${hash}` : hash;
}

export function cookieValue(cookieString, name) {
  for (const part of String(cookieString || "").split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === name) {
      return trimmed.slice(eq + 1).trim();
    }
  }
  return "";
}

function parseCookiePairs(raw) {
  const map = new Map();
  for (const part of String(raw || "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (k && v && !/[\r\n\0]/.test(k) && !/[\r\n\0]/.test(v)) {
      map.set(k, v);
    }
  }
  return map;
}

function formatCookieMap(map) {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * Normalize raw credential input (cookie header, bare session token, JSON object,
 * or browser cookie array) into { cookieString, accessToken, oaiDeviceId }.
 */
export function normalizeChatGptCredential(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    return { cookieString: "", accessToken: "", oaiDeviceId: "" };
  }

  let cookieString = "";
  let accessToken = "";

  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const pairs = new Map();
        for (const item of parsed) {
          if (item && typeof item.name === "string" && typeof item.value === "string" && item.value.trim()) {
            pairs.set(item.name.trim(), item.value.trim());
          }
        }
        cookieString = formatCookieMap(pairs);
      } else if (parsed && typeof parsed === "object") {
        if (typeof parsed.accessToken === "string" && parsed.accessToken.trim()) {
          accessToken = parsed.accessToken.trim().replace(/^Bearer\s+/i, "");
        }
        if (typeof parsed.cookie === "string" && parsed.cookie.trim()) {
          cookieString = formatCookieMap(parseCookiePairs(parsed.cookie));
        } else if (typeof parsed.sessionToken === "string" && parsed.sessionToken.trim()) {
          cookieString = `__Secure-next-auth.session-token=${parsed.sessionToken.trim()}`;
        } else {
          const source = parsed.cookies && typeof parsed.cookies === "object" ? parsed.cookies : parsed;
          const pairs = new Map();
          for (const [k, v] of Object.entries(source)) {
            if (typeof v === "string" && v.trim() && k !== "accessToken" && !/[\r\n\0]/.test(v)) {
              pairs.set(k.trim(), v.trim());
            }
          }
          cookieString = formatCookieMap(pairs);
        }
      }
    } catch {
      return { cookieString: "", accessToken: "", oaiDeviceId: "" };
    }
  } else {
    let raw = trimmed.replace(/^cookie:\s*/i, "").trim();
    if (/^bearer\s+/i.test(raw)) {
      accessToken = raw.replace(/^bearer\s+/i, "").trim();
    } else if (!raw.includes("=")) {
      if (raw.startsWith("eyJ") && raw.split(".").length === 3) {
        // Could be a bare NextAuth JWE or an OpenAI access token; NextAuth session cookies
        // are typically 5-segment JWEs or opaque tokens, while 3-part eyJ JWTs can be passed
        // both as accessToken or session-token cookie. Wrap non-3-part tokens as session cookie.
        accessToken = raw;
      } else {
        cookieString = `__Secure-next-auth.session-token=${raw}`;
      }
    } else {
      cookieString = formatCookieMap(parseCookiePairs(raw));
    }
  }

  const oaiDeviceId =
    cookieValue(cookieString, "oai-did") ||
    deterministicUuid(`chatgpt-web-did:${cookieString || accessToken}`);

  return { cookieString, accessToken, oaiDeviceId };
}

export function hasSessionCookie(cookieString) {
  const pairs = parseCookiePairs(cookieString);
  for (const name of pairs.keys()) {
    if (SESSION_COOKIE_RE.test(name)) return true;
  }
  return false;
}

export function extractSetCookieHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie().filter(Boolean);
  }
  if (typeof headers.raw === "function") {
    const raw = headers.raw();
    if (Array.isArray(raw?.["set-cookie"])) return raw["set-cookie"].filter(Boolean);
  }
  const single = typeof headers.get === "function" ? headers.get("set-cookie") : headers["set-cookie"];
  if (Array.isArray(single)) return single.filter(Boolean);
  if (typeof single === "string" && single.trim()) {
    return single.split(/,(?=\s*[A-Za-z0-9_.-]+=)/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function mergeSetCookieHeaders(currentCookie, setCookieHeaders) {
  const map = parseCookiePairs(currentCookie);
  let changed = false;

  for (const rawLine of setCookieHeaders || []) {
    const parts = String(rawLine).split(";");
    const first = parts.shift() || "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (!name || /[\r\n\0]/.test(val)) continue;

    let domainOk = true;
    let pathOk = true;
    let expired = false;
    for (const attr of parts) {
      const aeq = attr.indexOf("=");
      const ak = (aeq < 0 ? attr : attr.slice(0, aeq)).trim().toLowerCase();
      const av = aeq < 0 ? "" : attr.slice(aeq + 1).trim();
      if (ak === "domain") {
        const cleanDomain = av.replace(/^\./, "").toLowerCase();
        if (cleanDomain && cleanDomain !== "chatgpt.com" && cleanDomain !== "chat.openai.com") {
          domainOk = false;
        }
      } else if (ak === "path") {
        if (av && av !== "/") pathOk = false;
      } else if (ak === "max-age" && Number(av) <= 0) {
        expired = true;
      } else if (ak === "expires" && Date.parse(av) <= Date.now()) {
        expired = true;
      }
    }

    if (!domainOk || !pathOk) continue;

    if (expired || !val) {
      if (map.has(name)) {
        map.delete(name);
        changed = true;
      }
    } else if (map.get(name) !== val) {
      map.set(name, val);
      changed = true;
    }
  }

  return {
    cookieString: formatCookieMap(map),
    changed,
  };
}

export function detectCloudflareChallenge(status, headers, bodyText = "") {
  const mitigated =
    typeof headers?.get === "function"
      ? headers.get("cf-mitigated") === "challenge"
      : String(headers?.["cf-mitigated"] || "").toLowerCase() === "challenge";
  const contentType =
    typeof headers?.get === "function"
      ? headers.get("content-type") || ""
      : String(headers?.["content-type"] || "");
  const bodyStr = String(bodyText || "");
  const interstitial =
    /text\/html/i.test(contentType) &&
    (bodyStr.includes("/cdn-cgi/challenge-platform") ||
      /Enable JavaScript and cookies to continue|Just a moment|cf_chl/i.test(bodyStr));

  if ((status === 403 || status === 503) && (mitigated || interstitial)) {
    return {
      blocked: true,
      status: 403,
      code: "verification_required",
      message:
        "ChatGPT/Cloudflare requested interactive verification (cf-mitigated). Refresh cookies in Chrome or bind a clean residential proxy pool.",
    };
  }
  return null;
}

export function buildChatGptSessionHeaders(cookieString, oaiDeviceId) {
  const headers = {
    Accept: "application/json",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": CHATGPT_USER_AGENT,
    "Sec-CH-UA": CHATGPT_SEC_CH_UA,
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"Windows"',
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    Origin: CHATGPT_ORIGIN,
    Referer: `${CHATGPT_ORIGIN}/`,
  };
  if (oaiDeviceId) headers["OAI-Device-Id"] = oaiDeviceId;
  if (cookieString) headers.Cookie = cookieString;
  return headers;
}

export function buildChatGptApiHeaders({
  cookieString,
  accessToken,
  oaiDeviceId,
  sentinelToken = "",
  powToken = "",
  turnstileToken = "",
  acceptSse = false,
} = {}) {
  const headers = {
    ...buildChatGptSessionHeaders(cookieString, oaiDeviceId),
    "Content-Type": "application/json",
    Accept: acceptSse ? "text/event-stream" : "application/json",
    "OAI-Language": "en-US",
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (sentinelToken) headers["OpenAI-Sentinel-Chat-Requirements-Token"] = sentinelToken;
  if (powToken) headers["OpenAI-Sentinel-Proof-Token"] = powToken;
  if (turnstileToken) headers["OpenAI-Sentinel-Turnstile-Token"] = turnstileToken;
  return headers;
}

/**
 * Probe /api/auth/session for validity, accessToken, rotated cookies, and plan info.
 */
export async function probeChatGptAccount(rawCredential, { fetchFn, signal, oaiDeviceId } = {}) {
  const normalized = normalizeChatGptCredential(rawCredential);
  const deviceId = oaiDeviceId || normalized.oaiDeviceId;
  if (!normalized.cookieString && !normalized.accessToken) {
    return {
      valid: false,
      status: 401,
      code: "invalid_format",
      error: "Missing ChatGPT Web cookie (__Secure-next-auth.session-token) or session token",
    };
  }
  if (typeof fetchFn !== "function") {
    throw new Error("probeChatGptAccount requires fetchFn");
  }

  // If user pasted a bare 3-part Bearer JWT without cookies, validate via /backend-api/models
  if (!normalized.cookieString && normalized.accessToken) {
    const modelsRes = await fetchFn(CHATGPT_MODELS_URL, {
      method: "GET",
      headers: buildChatGptApiHeaders({ accessToken: normalized.accessToken, oaiDeviceId: deviceId }),
      signal: signal ?? undefined,
    });
    const text = await modelsRes.text().catch(() => "");
    const cf = detectCloudflareChallenge(modelsRes.status, modelsRes.headers, text);
    if (cf) return { valid: false, blocked: true, status: cf.status, code: cf.code, error: cf.message };
    if (!modelsRes.ok) {
      return {
        valid: false,
        status: modelsRes.status,
        code: modelsRes.status === 401 || modelsRes.status === 403 ? "expired" : "upstream_error",
        error: `ChatGPT token rejected (HTTP ${modelsRes.status})`,
      };
    }
    return {
      valid: true,
      status: 200,
      accessToken: normalized.accessToken,
      cookieString: "",
      oaiDeviceId: deviceId,
      changed: false,
      planType: "",
      planLabel: "",
      isDelinquent: false,
      accountId: "",
      email: "",
      expires: null,
      error: null,
    };
  }

  const res = await fetchFn(CHATGPT_SESSION_URL, {
    method: "GET",
    headers: buildChatGptSessionHeaders(normalized.cookieString, deviceId),
    signal: signal ?? undefined,
  });

  const bodyText = await res.text().catch(() => "");
  const cf = detectCloudflareChallenge(res.status, res.headers, bodyText);
  if (cf) {
    return { valid: false, blocked: true, status: cf.status, code: cf.code, error: cf.message };
  }

  const setCookies = extractSetCookieHeaders(res.headers);
  const merged = mergeSetCookieHeaders(normalized.cookieString, setCookies);

  if (res.status === 429) {
    return {
      valid: false,
      status: 429,
      code: "rate_limited",
      retryAfter: res.headers?.get?.("retry-after") || null,
      error: "ChatGPT session endpoint rate limited (429)",
    };
  }
  if (!res.ok) {
    return {
      valid: false,
      status: res.status,
      code: res.status === 401 || res.status === 403 ? "expired" : "upstream_error",
      cookieString: merged.cookieString,
      changed: merged.changed,
      error:
        res.status === 401 || res.status === 403
          ? "ChatGPT Web session cookie invalid or expired — copy __Secure-next-auth.session-token again"
          : `ChatGPT session endpoint failed (HTTP ${res.status})`,
    };
  }

  let data = null;
  try {
    data = JSON.parse(bodyText);
  } catch {
    return {
      valid: false,
      status: 502,
      code: "protocol_error",
      error: "Invalid JSON returned by ChatGPT /api/auth/session",
    };
  }

  const accessToken = typeof data?.accessToken === "string" ? data.accessToken.trim() : "";
  if (!accessToken) {
    return {
      valid: false,
      status: 401,
      code: "expired",
      cookieString: merged.cookieString,
      changed: merged.changed,
      error: "ChatGPT session is not signed in (no accessToken returned by /api/auth/session)",
    };
  }

  if (data?.expires && Number.isFinite(Date.parse(data.expires)) && Date.parse(data.expires) <= Date.now()) {
    return {
      valid: false,
      status: 401,
      code: "expired",
      cookieString: merged.cookieString,
      changed: merged.changed,
      error: `ChatGPT session expired at ${data.expires}`,
    };
  }

  const planRaw = typeof data?.account?.planType === "string" ? data.account.planType.trim().toLowerCase() : "";
  return {
    valid: true,
    status: 200,
    accessToken,
    cookieString: merged.cookieString,
    oaiDeviceId: deviceId,
    changed: merged.changed,
    planType: planRaw,
    planLabel: CHATGPT_PLANS[planRaw] || (planRaw ? `ChatGPT (${planRaw})` : ""),
    isDelinquent: data?.account?.isDelinquent === true,
    accountId: String(data?.account?.id || data?.user?.id || ""),
    email: String(data?.user?.email || ""),
    expires: data?.expires || null,
    error: null,
  };
}

export function resolveChatGptContextWindow(slug) {
  const s = String(slug || "").toLowerCase();
  if (s.includes("-pro")) return CHATGPT_PRO_CONTEXT_LIMIT;
  if (s.includes("mini") || s.includes("-instant") || s === "auto") return CHATGPT_INSTANT_CONTEXT_LIMIT;
  return CHATGPT_REASONING_CONTEXT_LIMIT;
}

export function resolveChatGptModelSpec(model, body = {}) {
  const raw = String(model || "gpt-4o").trim();
  const unprefixed = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const upstreamModel = MODEL_ALIAS_MAP[unprefixed] || unprefixed || "gpt-4o";
  const mappedEffort = MODEL_REASONING_EFFORT_MAP[unprefixed] || MODEL_REASONING_EFFORT_MAP[upstreamModel] || "";
  const requestedEffort =
    typeof body?.reasoning_effort === "string" && body.reasoning_effort.trim()
      ? body.reasoning_effort.trim().toLowerCase()
      : mappedEffort;

  return {
    requestedModel: unprefixed,
    upstreamModel,
    reasoningEffort: requestedEffort,
    contextLength: resolveChatGptContextWindow(unprefixed),
  };
}

export function normalizeChatGptModels(payload) {
  const rows = Array.isArray(payload?.models) ? payload.models : [];
  const titleCounts = new Map();
  for (const row of rows) {
    if (typeof row?.title === "string" && row.title.trim()) {
      titleCounts.set(row.title, (titleCounts.get(row.title) ?? 0) + 1);
    }
  }

  return rows
    .filter((m) => typeof m?.slug === "string" && m.slug.trim())
    .map((m) => {
      const slug = m.slug.trim();
      const title = (typeof m.title === "string" && m.title.trim()) || slug;
      const mimeTypes = m?.product_features?.attachments?.image_mime_types;
      const vision =
        Array.isArray(mimeTypes) &&
        mimeTypes.some((t) => ["image/gif", "image/jpeg", "image/png", "image/webp"].includes(t));
      const contextLength = Number.isFinite(Number(m.max_tokens)) && Number(m.max_tokens) > 0
        ? Number(m.max_tokens)
        : resolveChatGptContextWindow(slug);
      return {
        id: slug,
        name: titleCounts.get(title) > 1 ? `${title} (${slug})` : title,
        contextLength,
        vision,
      };
    });
}

export async function fetchChatGptWebModels(
  rawCredential,
  { fetchFn, signal, accessToken = "", oaiDeviceId = "" } = {}
) {
  if (typeof fetchFn !== "function") {
    throw new Error("fetchChatGptWebModels requires fetchFn");
  }
  const normalized = normalizeChatGptCredential(rawCredential);
  const deviceId = oaiDeviceId || normalized.oaiDeviceId;
  let token = accessToken || normalized.accessToken;
  let cookieString = normalized.cookieString;

  if (!token) {
    const probe = await probeChatGptAccount(rawCredential, { fetchFn, signal, oaiDeviceId: deviceId });
    if (!probe.valid) {
      return {
        models: [],
        blocked: probe.blocked === true,
        status: probe.status || 401,
        error: probe.error,
        cookieString: probe.cookieString || cookieString,
        changed: probe.changed === true,
      };
    }
    token = probe.accessToken;
    cookieString = probe.cookieString || cookieString;
  }

  const res = await fetchFn(CHATGPT_MODELS_URL, {
    method: "GET",
    headers: buildChatGptApiHeaders({
      cookieString,
      accessToken: token,
      oaiDeviceId: deviceId,
    }),
    signal: signal ?? undefined,
  });

  const bodyText = await res.text().catch(() => "");
  const cf = detectCloudflareChallenge(res.status, res.headers, bodyText);
  if (cf) {
    return { models: [], blocked: true, status: cf.status, error: cf.message, cookieString };
  }
  if (!res.ok) {
    return {
      models: [],
      status: res.status,
      error: `ChatGPT /backend-api/models failed (HTTP ${res.status})`,
      cookieString,
    };
  }

  try {
    const json = JSON.parse(bodyText);
    return {
      models: normalizeChatGptModels(json),
      accessToken: token,
      cookieString,
      status: 200,
    };
  } catch {
    return {
      models: [],
      status: 502,
      error: "Invalid JSON from ChatGPT /backend-api/models",
      cookieString,
    };
  }
}

// ------------------------------------------------------------ Sentinel PoW ---

export function buildSentinelConfig({
  oaiDeviceId = "",
  userAgent = CHATGPT_USER_AGENT,
  startTimeMs = Date.now(),
} = {}) {
  const navProp = ["hardwareConcurrency", "deviceMemory", "platform", "language"][
    Math.floor(Math.random() * 4)
  ];
  return [
    3000 + Math.floor(Math.random() * 2000), // screen dimensions product / viewport hint
    new Date(startTimeMs).toUTCString(),
    4294705152, // jsHeapSizeLimit nominal
    0, // nonce slot [3]
    userAgent,
    "", // script src placeholder
    "", // app commit / build hint
    "en-US",
    "en-US,en",
    0, // elapsed ms slot [9]
    navProp,
    "document",
    "onLine",
    startTimeMs / 1000,
    oaiDeviceId || deterministicUuid("sentinel-fallback"),
  ];
}

export function generateInitialSentinelPayload(opts = {}) {
  const config = buildSentinelConfig(opts);
  const encoded = Buffer.from(JSON.stringify(config), "utf8").toString("base64");
  return `gAAAAAC${encoded}`;
}

/**
 * Solve ChatGPT Web SHA3-512 prefix Proof-of-Work challenge.
 */
export function solveChatGptPow(
  seed,
  difficulty,
  { oaiDeviceId = "", userAgent = CHATGPT_USER_AGENT, maxIterations = 500_000, startTimeMs = Date.now() } = {}
) {
  const targetSeed = String(seed || "");
  const targetDiff = String(difficulty || "");
  if (!targetSeed || !targetDiff) {
    throw new Error("Invalid Sentinel PoW challenge parameters");
  }

  const config = buildSentinelConfig({ oaiDeviceId, userAgent, startTimeMs });
  const prefixLen = targetDiff.length;
  const diffLower = targetDiff.toLowerCase();

  for (let nonce = 0; nonce < maxIterations; nonce++) {
    config[3] = nonce;
    config[9] = Math.max(1, Date.now() - startTimeMs);
    const jsonBase64 = Buffer.from(JSON.stringify(config), "utf8").toString("base64");
    const hashHex = crypto
      .createHash("sha3-512")
      .update(targetSeed + jsonBase64)
      .digest("hex");

    if (hashHex.slice(0, prefixLen) <= diffLower) {
      return `gAAAAAB${jsonBase64}`;
    }
  }

  throw new Error(`ChatGPT Sentinel PoW solver exceeded ${maxIterations} iterations`);
}

export async function fetchSentinelRequirements({
  cookieString,
  accessToken,
  oaiDeviceId,
  fetchFn,
  signal,
  maxPowIterations = 500_000,
} = {}) {
  const initialP = generateInitialSentinelPayload({ oaiDeviceId });
  const res = await fetchFn(CHATGPT_SENTINEL_URL, {
    method: "POST",
    headers: buildChatGptApiHeaders({
      cookieString,
      accessToken,
      oaiDeviceId,
    }),
    body: JSON.stringify({ p: initialP }),
    signal: signal ?? undefined,
  });

  const bodyText = await res.text().catch(() => "");
  const cf = detectCloudflareChallenge(res.status, res.headers, bodyText);
  if (cf) {
    return { ok: false, blocked: true, status: cf.status, code: cf.code, error: cf.message };
  }

  const setCookies = extractSetCookieHeaders(res.headers);
  const merged = mergeSetCookieHeaders(cookieString, setCookies);

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      code: res.status === 401 || res.status === 403 ? "expired" : res.status === 429 ? "rate_limited" : "sentinel_error",
      cookieString: merged.cookieString,
      changed: merged.changed,
      error: `Sentinel chat-requirements failed (HTTP ${res.status}): ${bodyText.slice(0, 200)}`,
    };
  }

  let reqData;
  try {
    reqData = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      status: 502,
      code: "protocol_error",
      cookieString: merged.cookieString,
      changed: merged.changed,
      error: "Invalid JSON from ChatGPT sentinel/chat-requirements",
    };
  }

  const sentinelToken = typeof reqData?.token === "string" ? reqData.token : "";
  if (!sentinelToken) {
    return {
      ok: false,
      status: 502,
      code: "protocol_error",
      cookieString: merged.cookieString,
      changed: merged.changed,
      error: "Missing token in ChatGPT sentinel/chat-requirements response",
    };
  }

  let powToken = "";
  if (reqData?.proofofwork?.required) {
    powToken = solveChatGptPow(reqData.proofofwork.seed, reqData.proofofwork.difficulty, {
      oaiDeviceId,
      maxIterations: maxPowIterations,
    });
  }

  return {
    ok: true,
    sentinelToken,
    powToken,
    turnstileRequired: Boolean(reqData?.turnstile?.required),
    arkoseRequired: Boolean(reqData?.arkose?.required),
    persona: reqData?.persona || "",
    cookieString: merged.cookieString,
    changed: merged.changed,
  };
}

// ------------------------------------------------------------ Prompt Builder -

export function buildChatGptPrompt(messages, body = {}, options = {}) {
  const normalizedMessages = (Array.isArray(messages) ? messages : [])
    .map((m) => ({
      role: m?.role || "user",
      content: extractText(m?.content ?? ""),
    }))
    .filter((m) => m.content.trim().length > 0);

  const userMessages = normalizedMessages.filter((m) => m.role === "user");
  const lastUser = userMessages[userMessages.length - 1];
  const lastUserContent = lastUser?.content ?? "";
  const lastUserIdx = lastUser ? normalizedMessages.lastIndexOf(lastUser) : -1;
  const priorTurns = normalizedMessages.filter(
    (m, i) => i < lastUserIdx && (m.role === "user" || m.role === "assistant")
  );
  const systemText = normalizedMessages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const toolMode = options.disableToolCalling ? false : hasTools(body);

  let basePrompt = lastUserContent;
  if (priorTurns.length === 0 && systemText) {
    basePrompt = `System:\n${systemText}\n\n${lastUserContent}`;
  } else if (priorTurns.length > 0) {
    const historyLines = priorTurns.map(
      (m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`
    );
    const parts = [];
    if (systemText) parts.push(`System:\n${systemText}`);
    parts.push(`Previous conversation:\n${historyLines.join("\n\n")}`);
    parts.push(`Current user message:\n${lastUserContent}`);
    basePrompt = parts.join("\n\n");
  }

  if (!toolMode) {
    return {
      prompt: basePrompt,
      toolMode: false,
      lastUserContent,
      systemText,
    };
  }

  const instructions = buildToolInstructions(body, "fenced");
  const { mode, forced } = selectableTools(body);
  const reminder = buildToolReminder("fenced", { mode, forced });
  const transcript = renderToolTranscript(messages, "fenced");
  const parts = [];
  if (instructions) parts.push(instructions);
  if (basePrompt) parts.push(basePrompt);
  for (const t of transcript) parts.push(t.text);
  if (reminder) parts.push(reminder);

  return {
    prompt: parts.join("\n\n"),
    toolMode: true,
    lastUserContent,
    systemText,
  };
}

export function buildChatGptConversationBody({
  modelSpec,
  prompt,
  parentMessageId = "",
  conversationId = "",
  persistSession = false,
  timezoneOffsetMin = -420,
} = {}) {
  const messageId = crypto.randomUUID();
  const resolvedParentId = parentMessageId || crypto.randomUUID();

  const payload = {
    action: "next",
    messages: [
      {
        id: messageId,
        author: { role: "user" },
        create_time: Math.floor(Date.now() / 1000),
        content: {
          content_type: "text",
          parts: [prompt],
        },
        metadata: {},
      },
    ],
    parent_message_id: resolvedParentId,
    model: modelSpec?.upstreamModel || "gpt-4o",
    timezone_offset_min: timezoneOffsetMin,
    suggestions: [],
    history_and_training_disabled: !persistSession,
    conversation_mode: { kind: "primary_assistant" },
    force_paragen: false,
    force_rate_limit: false,
    reset_rate_limits: false,
    websocket_request_id: crypto.randomUUID(),
  };

  if (conversationId) {
    payload.conversation_id = conversationId;
  }
  if (modelSpec?.reasoningEffort) {
    payload.reasoning_effort = modelSpec.reasoningEffort;
  }
  return { payload, messageId, parentMessageId: resolvedParentId };
}

// ----------------------------------------------- delta_encoding: v1 Reader ---

const AUXILIARY_EVENT_TYPES = new Set([
  "resume_conversation_token",
  "message_marker",
  "server_ste_metadata",
  "conversation_detail_metadata",
  "title_generation",
  "moderation",
]);

function flattenThoughtParts(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => {
      if (typeof p === "string") return p;
      if (p && typeof p === "object") {
        return typeof p.content === "string"
          ? p.content
          : typeof p.summary === "string"
            ? p.summary
            : "";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractTextParts(parts) {
  if (!Array.isArray(parts)) return "";
  return parts.filter((p) => typeof p === "string").join("");
}

/**
 * Incremental ChatGPT Web SSE reader supporting both:
 *  - `delta_encoding: v1` / `event: delta` patches (single and batch `o: "patch"`)
 *  - legacy `data: {"message": ...}` JSON frames
 * Captures assistant text, reasoning/thoughts, conversation/message IDs, hidden flags,
 * upstream errors, and completion state.
 */
export class ChatGptStreamReader {
  constructor() {
    this.buffer = "";
    this.text = "";
    this.reasoning = "";
    this.complete = false;
    this.handedOff = false;
    this.hidden = false;
    this.upstreamError = null;
    this.conversationId = "";
    this.assistantMessageId = "";

    this.operation = "add";
    this.path = "";
    this.currentChannel = "final";
    this.currentRole = "";
    this.currentContentType = "text";
    this.currentRecipient = "all";
    this.visible = false;
    this.inThoughts = false;
  }

  push(chunk) {
    this.buffer += String(chunk || "").replace(/\r\n/g, "\n");
    let changed = false;

    let boundary;
    while ((boundary = this.buffer.indexOf("\n\n")) >= 0) {
      const block = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      if (this.processBlock(block)) changed = true;
    }
    return changed;
  }

  end() {
    let changed = false;
    if (this.buffer.trim()) {
      const tail = this.buffer;
      this.buffer = "";
      if (this.processBlock(tail)) changed = true;
    }
    return changed;
  }

  processBlock(block) {
    let event = "";
    const dataLines = [];
    for (const line of String(block || "").split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return false;
    const rawData = dataLines.join("\n").trim();
    if (!rawData) return false;

    if (rawData === "[DONE]") {
      this.complete = true;
      return true;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawData);
      if (typeof parsed === "string" && parsed !== "[DONE]" && /^[\[{]/.test(parsed.trim())) {
        parsed = JSON.parse(parsed);
      }
    } catch {
      return false;
    }

    const beforeTextLen = this.text.length;
    const beforeReasonLen = this.reasoning.length;
    const beforeComplete = this.complete;

    this.acceptFrame({ event, data: parsed });

    return (
      this.text.length !== beforeTextLen ||
      this.reasoning.length !== beforeReasonLen ||
      this.complete !== beforeComplete ||
      Boolean(this.upstreamError) ||
      this.hidden ||
      this.handedOff
    );
  }

  acceptFrame({ event, data }) {
    if (data === "[DONE]" || data?.type === "message_stream_complete") {
      this.complete = true;
      return;
    }
    if (data?.error) {
      const msg = typeof data.error === "string" ? data.error : data.error?.message || JSON.stringify(data.error);
      this.upstreamError = msg;
      return;
    }
    if (event === "delta_encoding") {
      return;
    }
    if (event === "delta") {
      if (!data || typeof data !== "object") return;
      this.operation = data.o ?? this.operation;
      this.path = data.p ?? this.path;
      this.applyPatch({ ...data, o: this.operation, p: this.path });
      return;
    }

    // Standard message envelope or unnamed JSON frame
    if (data && typeof data === "object") {
      if (typeof data.conversation_id === "string" && data.conversation_id) {
        this.conversationId = data.conversation_id;
      }
      if (data.type === "stream_handoff") {
        this.handedOff = true;
        return;
      }
      if (data.v?.message || data.message) {
        this.acceptMessageObject(data.v?.message || data.message);
        return;
      }
      if (AUXILIARY_EVENT_TYPES.has(data.type)) {
        return;
      }
      if (typeof data.o === "string" || typeof data.p === "string") {
        this.operation = data.o ?? this.operation;
        this.path = data.p ?? this.path;
        this.applyPatch({ ...data, o: this.operation, p: this.path });
      }
    }
  }

  acceptMessageObject(message) {
    if (!message || typeof message !== "object") return;
    if (typeof message.id === "string" && message.id) {
      if (message.author?.role === "assistant") {
        this.assistantMessageId = message.id;
      }
    }
    const role = message.author?.role || this.currentRole;
    this.currentRole = role;
    if (role !== "assistant") return;

    if (message.metadata?.is_visually_hidden_from_conversation === true) {
      this.hidden = true;
      return;
    }

    const recipient = message.recipient ?? "all";
    const channel = message.channel || "final";
    const ctype = message.content?.content_type || "text";
    this.currentRecipient = recipient;
    this.currentChannel = channel;
    this.currentContentType = ctype;

    if (ctype === "thoughts") {
      this.inThoughts = true;
      this.visible = false;
      const thought = flattenThoughtParts(message.content?.thoughts || message.content?.parts);
      if (thought && thought.length >= this.reasoning.length) {
        this.reasoning = thought;
      }
    } else if (recipient === "all" && (channel === "final" || !message.channel)) {
      this.inThoughts = false;
      this.visible = true;
      if (ctype === "text" || ctype === "multimodal_text") {
        const text = extractTextParts(message.content?.parts);
        if (text) this.text = text;
      }
    } else {
      this.visible = false;
      this.inThoughts = false;
    }

    if (message.status === "finished_successfully") {
      this.complete = true;
    }
  }

  applyPatch(patch) {
    if (!patch || typeof patch !== "object") return;
    if (patch.o === "patch" && Array.isArray(patch.v)) {
      for (const op of patch.v) {
        this.operation = op.o ?? this.operation;
        this.path = op.p ?? this.path;
        this.applyPatch({ ...op, o: this.operation, p: this.path });
      }
      return;
    }

    if ((patch.p === "" || patch.p === "/") && patch.v && typeof patch.v === "object") {
      if (typeof patch.v.conversation_id === "string" && patch.v.conversation_id) {
        this.conversationId = patch.v.conversation_id;
      }
      if (patch.v.message) {
        this.acceptMessageObject(patch.v.message);
      }
      return;
    }

    const p = String(patch.p || "");
    if (this.currentRole === "assistant" && p === "/message/metadata/is_visually_hidden_from_conversation" && patch.v === true) {
      this.hidden = true;
      return;
    }
    if (p === "/message/status") {
      if (patch.v === "finished_successfully") this.complete = true;
      return;
    }
    if (p === "/message/channel" && typeof patch.v === "string") {
      this.currentChannel = patch.v;
      return;
    }
    if (p === "/message/recipient" && typeof patch.v === "string") {
      this.currentRecipient = patch.v;
      return;
    }

    if (this.inThoughts && (p.startsWith("/message/content/thoughts/") || p.startsWith("/message/content/parts/"))) {
      if (typeof patch.v === "string") {
        if (patch.o === "append") this.reasoning += patch.v;
        else if (patch.o === "add" || patch.o === "replace") {
          this.reasoning = patch.v.length >= this.reasoning.length ? patch.v : this.reasoning + patch.v;
        }
      } else if (patch.v && typeof patch.v === "object") {
        const chunk = typeof patch.v.content === "string" ? patch.v.content : patch.v.summary || "";
        if (chunk) this.reasoning += (this.reasoning ? "\n" : "") + chunk;
      }
      return;
    }

    if (!this.visible) return;

    if (p === "/message/content/parts/0" || /^\/message\/content\/parts\/\d+$/.test(p)) {
      if (typeof patch.v !== "string") return;
      if (patch.o === "append") {
        this.text += patch.v;
      } else if (patch.o === "replace" || patch.o === "add") {
        if (p === "/message/content/parts/0") {
          this.text = patch.v;
        } else {
          this.text += patch.v;
        }
      }
    }
  }

  evaluateOutcome(modelId = "") {
    if (this.upstreamError) {
      return {
        ok: false,
        status: 502,
        code: "upstream_error",
        message: `ChatGPT Web upstream error${modelId ? ` (${modelId})` : ""}: ${this.upstreamError}`,
      };
    }
    if (this.handedOff && !this.text.trim()) {
      return {
        ok: false,
        status: 502,
        code: "stream_handoff",
        message: "ChatGPT Web handed off stream to an async worker; inline answer unavailable",
      };
    }
    if (this.hidden && !this.text.trim()) {
      return {
        ok: false,
        status: 422,
        code: "hidden_response",
        message: "ChatGPT Web hid the assistant response (moderation or policy filter)",
      };
    }
    if (!this.text.trim() && !this.reasoning.trim()) {
      return {
        ok: false,
        status: 502,
        code: "empty_response",
        message: `ChatGPT Web returned empty response${modelId ? ` for ${modelId}` : ""}`,
      };
    }
    return {
      ok: true,
      text: this.text,
      reasoning: this.reasoning,
      conversationId: this.conversationId,
      assistantMessageId: this.assistantMessageId,
    };
  }
}
