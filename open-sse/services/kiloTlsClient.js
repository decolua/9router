// TLS-impersonating HTTP client for Kilo Free (kilo-free / kf) via wreq-js.
// Combines Chrome 133 BoringSSL TLS impersonation with strict proxy awareness,
// fail-fast proxy connect timeout, and stream error cleanup.

import {
  createWreqSessionPool,
  wrapStreamWithErrorCleanup,
} from "./wreqSessionPool.js";

const DEFAULT_TIMEOUT_MS = 120000;
const PROXY_CONNECT_TIMEOUT_MS = 12000;
const MAX_TLS_SESSIONS = 16;
const SESSION_IDLE_TTL_MS = 3 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

function normalizeProxyUrl(proxyUrl = "") {
  return typeof proxyUrl === "string" ? proxyUrl.trim() : "";
}

function isRelayProxy(proxyUrl = "") {
  return /workers\.dev|vercel\.app|pages\.dev|deno\.dev/i.test(proxyUrl);
}

function sessionKeyFor(proxyUrl = "") {
  const normalized = normalizeProxyUrl(proxyUrl);
  return !normalized || isRelayProxy(normalized) ? "direct" : normalized;
}

const kiloPool = createWreqSessionPool({
  namespace: "kilo",
  maxSessions: MAX_TLS_SESSIONS,
  idleTtlMs: SESSION_IDLE_TTL_MS,
  sweepIntervalMs: SESSION_SWEEP_INTERVAL_MS,
  buildSessionOptions: (proxyUrl) => {
    const opts = { profile: "chrome_133" };
    if (proxyUrl && !isRelayProxy(proxyUrl)) {
      opts.proxy = proxyUrl;
    }
    return opts;
  },
});

export function sweepIdleTlsSessions(now = Date.now(), idleTtlMs = SESSION_IDLE_TTL_MS) {
  return kiloPool.sweepIdle(now, idleTtlMs);
}

export const __test__ = {
  MAX_TLS_SESSIONS,
  SESSION_IDLE_TTL_MS,
  getSessionCacheSize: () => kiloPool.sessionCache.size,
  sweepIdleTlsSessions,
  clearAllSessions: () => kiloPool.resetAll(),
};

/**
 * Fetch through Chrome 133 BoringSSL TLS session (wreq-js).
 * When `proxy` is specified, enforces a 12s connect/headers timeout and propagates errors
 * so the caller can rotate proxies instead of falling back to the host IP.
 */
export async function kiloTlsFetch(
  url,
  init = {},
  { signal, timeoutMs = DEFAULT_TIMEOUT_MS, connectTimeoutMs = PROXY_CONNECT_TIMEOUT_MS, proxy, onStreamError } = {}
) {
  const proxyUrl = normalizeProxyUrl(proxy || init.proxy || "");
  const cacheKey = sessionKeyFor(proxyUrl);
  let entry;
  let session;

  try {
    ({ entry, session } = await kiloPool.acquire(cacheKey, proxyUrl));
  } catch (error) {
    if (proxyUrl) {
      throw error;
    }
    console.warn(`[KiloTLS] wreq-js unavailable (${error?.message || error}), failing open to native fetch`);
    return fetch(url, {
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      signal,
    });
  }

  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    kiloPool.release(entry);
  };

  const connectCtrl = proxyUrl && connectTimeoutMs > 0 ? new AbortController() : null;
  const connectTimer = connectCtrl
    ? setTimeout(() => connectCtrl.abort(new Error(`Proxy connect timeout (${connectTimeoutMs}ms)`)), connectTimeoutMs)
    : null;

  let mergedSignal = signal || undefined;
  if (connectCtrl) {
    mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;
  }

  const options = {
    method: init.method || "GET",
    headers: init.headers,
    redirect: "follow",
    timeout: timeoutMs,
  };
  if (init.body !== undefined) options.body = init.body;
  if (mergedSignal) options.signal = mergedSignal;

  try {
    const res = await session.fetch(url, options);
    if (connectTimer) clearTimeout(connectTimer);
    if (res.status === 429) {
      kiloPool.retire(cacheKey, entry);
    }
    const headers = {};
    res.headers?.forEach?.((value, key) => {
      headers[key] = value;
    });
    const wrappedBody = wrapStreamWithErrorCleanup(
      res.body,
      (streamErr) => {
        kiloPool.retire(cacheKey, entry);
        onStreamError?.(streamErr);
      },
      releaseOnce
    );
    return new Response(wrappedBody, { status: res.status, statusText: res.statusText, headers });
  } catch (fetchErr) {
    if (connectTimer) clearTimeout(connectTimer);
    kiloPool.retire(cacheKey, entry);
    releaseOnce();
    if (proxyUrl) {
      if (connectCtrl?.signal.aborted && !signal?.aborted) {
        throw new Error(`Proxy connect/headers timeout (${connectTimeoutMs}ms)`);
      }
      throw fetchErr;
    }
    console.warn(`[KiloTLS] Session fetch failed (${fetchErr.message}), falling back to native fetch`);
    return fetch(url, {
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      signal,
    });
  }
}
