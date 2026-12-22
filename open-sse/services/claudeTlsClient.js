// Claude Code wire-faithful HTTP client for api.anthropic.com.
//
// Node's undici sends its own ClientHello and header order; Claude Code
// 2.1.337 (macOS arm64) sends a different, deterministic one. This client
// replays the captured native handshake through wreq-js (verified byte-equal
// once random/session-id/key-share bytes are masked) and writes request
// headers in Claude Code's order and casing.
//
// wreq-js is lazy-loaded; until it is ready (or when it cannot load) callers
// keep the native undici path, so the chat path never waits on an npm install.

import { loadRuntimeDep } from "./lazyRuntime.js";
import { CLAUDE_TLS_POOL_IDLE_TIMEOUT_MS } from "../config/runtimeConfig.js";

// Captured ClientHello of Claude Code 2.1.337 → api.anthropic.com (messages connection).
const CLAUDE_CODE_TLS_OPTIONS = {
  alpnProtocols: ["HTTP1"],
  greaseEnabled: false,
  permuteExtensions: false,
  enableOcspStapling: true,
  enableSignedCertTimestamps: true,
  enableEchGrease: false,
  sessionTicket: true,
  preSharedKey: true,
  pskDheKe: true,
  renegotiation: true,
  minTlsVersion: "1.2",
  maxTlsVersion: "1.3",
  curvesList: "X25519MLKEM768:X25519:P-256:P-384",
  cipherList: [
    "TLS_AES_128_GCM_SHA256",
    "TLS_AES_256_GCM_SHA384",
    "TLS_CHACHA20_POLY1305_SHA256",
    "ECDHE-ECDSA-AES128-GCM-SHA256",
    "ECDHE-RSA-AES128-GCM-SHA256",
    "ECDHE-ECDSA-AES256-GCM-SHA384",
    "ECDHE-RSA-AES256-GCM-SHA384",
    "ECDHE-ECDSA-CHACHA20-POLY1305",
    "ECDHE-RSA-CHACHA20-POLY1305",
    "ECDHE-ECDSA-AES128-SHA",
    "ECDHE-RSA-AES128-SHA",
    "ECDHE-ECDSA-AES256-SHA",
    "ECDHE-RSA-AES256-SHA",
    "AES128-GCM-SHA256",
    "AES256-GCM-SHA384",
    "AES128-SHA",
    "AES256-SHA",
  ].join(":"),
  sigalgsList: [
    "ecdsa_secp256r1_sha256",
    "rsa_pss_rsae_sha256",
    "rsa_pkcs1_sha256",
    "ecdsa_secp384r1_sha384",
    "rsa_pss_rsae_sha384",
    "rsa_pkcs1_sha384",
    "rsa_pss_rsae_sha512",
    "rsa_pkcs1_sha512",
    "ed25519",
    "ecdsa_secp521r1_sha512",
    "rsa_pkcs1_sha1",
  ].join(":"),
  // server_name, extended_master_secret, renegotiation_info, supported_groups,
  // ec_point_formats, session_ticket, alpn, status_request, signature_algorithms,
  // signed_certificate_timestamp, key_share, psk_key_exchange_modes, supported_versions
  extensionPermutation: [0, 23, 65281, 10, 11, 35, 16, 5, 13, 18, 51, 45, 43],
};

// Claude Code 2.1.337 /v1/messages header order and casing (captured on the wire).
const CLAUDE_CODE_HEADER_ORDER = [
  "Accept",
  "Authorization",
  "Content-Type",
  "User-Agent",
  "X-Claude-Code-Session-Id",
  "X-Stainless-Arch",
  "X-Stainless-Lang",
  "X-Stainless-OS",
  "X-Stainless-Package-Version",
  "X-Stainless-Retry-Count",
  "X-Stainless-Runtime",
  "X-Stainless-Runtime-Version",
  "X-Stainless-Timeout",
  "anthropic-beta",
  "anthropic-dangerous-direct-browser-access",
  "anthropic-dispatch-id",
  "anthropic-version",
  "x-app",
  "x-claude-1p-request-class",
  "x-claude-code-prompt-id",
  "x-claude-code-request-class",
  "x-claude-code-sandy-plover",
  "x-client-request-id",
  "Connection",
  "Host",
  "Accept-Encoding",
  "Content-Length",
];
const CANONICAL_NAME = new Map(CLAUDE_CODE_HEADER_ORDER.map((name) => [name.toLowerCase(), name]));
const CLAUDE_CODE_ACCEPT_ENCODING = "gzip, deflate, br, zstd";

const TRANSPORTS_MAX = 8;
const transports = new Map();
let wreqModule = null;
let wreqLoading = null;

function warmWreq() {
  if (wreqModule || wreqLoading) return;
  wreqLoading = loadRuntimeDep("wreq-js")
    .then((mod) => {
      if (typeof mod?.createTransport !== "function" || typeof mod?.fetch !== "function") {
        throw new Error("wreq-js runtime is missing createTransport/fetch");
      }
      wreqModule = mod;
    })
    .catch((error) => {
      console.warn(`[ClaudeTLS] wreq-js unavailable, keeping native TLS: ${error?.message || error}`);
    })
    .finally(() => { wreqLoading = null; });
}

let disabled = false;

/** Non-blocking: true once wreq-js is loaded; otherwise starts loading and returns false. */
export function isClaudeTlsReady() {
  if (disabled) return false;
  if (wreqModule) return true;
  warmWreq();
  return false;
}

function proxyKey(proxyUrl) {
  const raw = typeof proxyUrl === "string" ? proxyUrl.trim() : "";
  if (!raw) return "";
  try {
    // Credentials stay part of the cache identity but never reach logs/headers.
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "proxy";
  }
}

async function getTransport(proxyUrl, fresh) {
  const key = `${fresh ? "fresh" : "pooled"}::${proxyUrl || ""}`;
  if (!transports.has(key)) {
    if (transports.size >= TRANSPORTS_MAX) {
      const oldestKey = transports.keys().next().value;
      const oldest = transports.get(oldestKey);
      transports.delete(oldestKey);
      // close() only drops idle sockets; in-flight streams keep running.
      oldest.then((t) => t.close()).catch(() => {});
    }
    const promise = wreqModule.createTransport({
      emulation: { tlsOptions: CLAUDE_CODE_TLS_OPTIONS },
      ...(proxyUrl ? { proxy: proxyUrl } : {}),
      // A fresh-socket retry must not reuse a pooled (possibly dead) connection.
      ...(fresh ? { poolMaxIdlePerHost: 0 } : { poolIdleTimeout: CLAUDE_TLS_POOL_IDLE_TIMEOUT_MS }),
    }).catch((error) => {
      transports.delete(key);
      throw error;
    });
    transports.set(key, promise);
  }
  return transports.get(key);
}

function toEntries(headers) {
  if (!headers) return [];
  if (typeof Headers !== "undefined" && headers instanceof Headers) return [...headers.entries()];
  if (Array.isArray(headers)) return headers;
  return Object.entries(headers);
}

/** Order + canonicalize headers the way Claude Code writes them; unknown headers keep their order after. */
export function orderClaudeHeaders(headers, url, body) {
  const byName = new Map();
  for (const [name, value] of toEntries(headers)) {
    if (value === undefined || value === null) continue;
    byName.set(String(name).toLowerCase(), [String(name), String(value)]);
  }
  const host = new URL(url).host;
  if (!byName.has("connection")) byName.set("connection", ["Connection", "keep-alive"]);
  byName.set("host", ["Host", host]);
  if (!byName.has("accept-encoding")) byName.set("accept-encoding", ["Accept-Encoding", CLAUDE_CODE_ACCEPT_ENCODING]);
  if (body !== undefined && body !== null) {
    byName.set("content-length", ["Content-Length", String(Buffer.byteLength(body))]);
  }

  const ordered = [];
  for (const name of CLAUDE_CODE_HEADER_ORDER) {
    const entry = byName.get(name.toLowerCase());
    if (!entry) continue;
    ordered.push([name, entry[1]]);
    byName.delete(name.toLowerCase());
  }
  for (const [lower, [name, value]] of byName) ordered.push([CANONICAL_NAME.get(lower) || name, value]);
  return ordered;
}

/** wreq-js trusts only public roots; a TLS-inspecting proxy/antivirus CA fails here, not on undici. */
export function isClaudeTlsCertError(error) {
  return /CERTIFICATE_VERIFY_FAILED|self[- ]signed|unable to get local issuer/i.test(String(error?.message || ""));
}

/** Stop using the Claude Code wire for this process (native undici takes over). */
export function disableClaudeTls(reason) {
  if (disabled) return;
  disabled = true;
  console.warn(`[ClaudeTLS] disabled, falling back to native TLS: ${reason}`);
}

/**
 * fetch-compatible adapter for proxyAwareFetch's `directFetch`. Returns a native
 * Response with the live (already-decompressed) body stream.
 */
export async function claudeTlsFetch(url, options = {}, proxyUrl = "") {
  const transport = await getTransport(proxyUrl || "", options.forceFreshSocket === true);
  const body = options.body ?? undefined;
  const res = await wreqModule.fetch(url, {
    transport,
    method: options.method || "POST",
    headers: orderClaudeHeaders(options.headers, url, body),
    ...(body !== undefined ? { body } : {}),
    disableDefaultHeaders: true,
    redirect: "manual",
    // The executor owns connect/stall timeouts via the signal; streams may run for minutes.
    timeout: 0,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const responseHeaders = new Headers();
  res.headers?.forEach?.((value, key) => responseHeaders.append(key, value));
  if (proxyUrl) responseHeaders.set("x-9r-proxy-via", proxyKey(proxyUrl));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: responseHeaders });
}

export const __test__ = { CLAUDE_CODE_TLS_OPTIONS, CLAUDE_CODE_HEADER_ORDER, transports };
