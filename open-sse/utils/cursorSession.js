// Cursor 3.34 stores the IDE login with Electron safeStorage and binds the
// refresh token to a P-256 DPoP key. AgentService calls still use
// Authorization: Bearer <jwt>. DPoP proofs are only for /oauth/token,
// /auth/poll, and /auth/logout.

import { createCipheriv, createDecipheriv, pbkdf2Sync } from "crypto";
import zlib from "zlib";
import { isDpopPrivateJwk, randomJti, signDpopProof } from "./dpop.js";
import { proxyAwareFetch } from "./proxyFetch.js";

export const CURSOR_SAFE_STORAGE_PREFIX = "cursor-safe-storage:v1:";
export const CURSOR_SESSION_REFRESH_PREFIX = "session_rt_";
export const CURSOR_TOKEN_URL = "https://api2.cursor.sh/oauth/token";
const SAFE_STORAGE_SALT = "saltysalt";
const SAFE_STORAGE_ITERATIONS = 1003;
const REFRESH_LEAD_MS = 60 * 1000;

export function isEncryptedCursorSecret(value) {
  return typeof value === "string" && value.startsWith(CURSOR_SAFE_STORAGE_PREFIX);
}

function safeStorageKey(password) {
  return pbkdf2Sync(String(password), SAFE_STORAGE_SALT, SAFE_STORAGE_ITERATIONS, 16, "sha1");
}

export function encryptCursorSafeStorage(plaintext, password) {
  const cipher = createCipheriv("aes-128-cbc", safeStorageKey(password), Buffer.alloc(16, 0x20));
  const body = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  return CURSOR_SAFE_STORAGE_PREFIX + Buffer.concat([Buffer.from("v10"), body]).toString("base64");
}

export function decryptElectronSafeStorage(blob, password) {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const prefix = buf.subarray(0, 3).toString("latin1");
  if (prefix !== "v10" && prefix !== "v11") {
    throw new Error("Cursor safe-storage value is not an Electron secret");
  }
  const decipher = createDecipheriv("aes-128-cbc", safeStorageKey(password), Buffer.alloc(16, 0x20));
  return Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]).toString("utf8");
}

export function decryptCursorSafeStorage(wrapped, password) {
  if (!isEncryptedCursorSecret(wrapped)) {
    throw new Error("Cursor secret is not a cursor-safe-storage value");
  }
  const blob = Buffer.from(wrapped.slice(CURSOR_SAFE_STORAGE_PREFIX.length), "base64");
  return decryptElectronSafeStorage(blob, password);
}

export function cursorDpopJwkFromMaterial(material) {
  if (isDpopPrivateJwk(material)) {
    const { kty, crv, x, y, d } = material;
    return { kty, crv, x, y, d };
  }
  const pub = material?.publicJwk;
  if (material?.kind === "webcrypto-p256" && isDpopPrivateJwk({ ...pub, d: material.privateKeyD })) {
    return { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y, d: material.privateKeyD };
  }
  return null;
}

export function decodeStoredDpopKey(raw, password) {
  if (raw == null || raw === "") return null;
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (value?.type === "Buffer" && Array.isArray(value.data)) {
    if (!password) throw new Error("Cursor DPoP key is encrypted at rest");
    value = JSON.parse(decryptElectronSafeStorage(Buffer.from(value.data), password));
  }
  return cursorDpopJwkFromMaterial(value);
}

export function unwrapCursorStoredSession(session, password) {
  const accessToken = isEncryptedCursorSecret(session?.accessToken)
    ? decryptCursorSafeStorage(session.accessToken, password)
    : session?.accessToken;
  const refreshToken = isEncryptedCursorSecret(session?.refreshToken)
    ? decryptCursorSafeStorage(session.refreshToken, password)
    : session?.refreshToken || null;
  const dpopJwk = decodeStoredDpopKey(session?.dpopKey, password);
  return { accessToken, refreshToken, machineId: session?.machineId, dpopJwk };
}

export function cursorAccessTokenExpiresAtMs(token) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export function cursorSessionNeedsRefresh(credentials, nowMs = Date.now()) {
  const refreshToken = credentials?.refreshToken;
  const dpopJwk = credentials?.providerSpecificData?.dpopJwk;
  if (!refreshToken?.startsWith(CURSOR_SESSION_REFRESH_PREFIX) || !isDpopPrivateJwk(dpopJwk)) return false;
  const exp = cursorAccessTokenExpiresAtMs(credentials?.accessToken)
    ?? (credentials?.expiresAt ? Date.parse(credentials.expiresAt) : NaN);
  if (!Number.isFinite(exp)) return false;
  return exp - nowMs <= REFRESH_LEAD_MS;
}

export async function refreshCursorSession({
  refreshToken,
  dpopJwk,
  tokenUrl = CURSOR_TOKEN_URL,
  fetchImpl = fetch,
  proxyOptions = null,
  nowMs = Date.now,
} = {}) {
  if (!refreshToken?.startsWith(CURSOR_SESSION_REFRESH_PREFIX)) return null;
  if (!isDpopPrivateJwk(dpopJwk)) return { error: "cursor_dpop_key_missing" };
  const proof = await signDpopProof({
    key: dpopJwk,
    url: tokenUrl,
    jti: randomJti(),
    iat: Math.floor(nowMs / 1000),
  });
  const send = proxyOptions ? (url, init) => proxyAwareFetch(url, init, proxyOptions) : fetchImpl;
  const response = await send(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/json", DPoP: proof },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.access_token !== "string" || !body.access_token) {
    return { error: body.error || "cursor_refresh_failed", status: response.status };
  }
  const expiresAtMs = cursorAccessTokenExpiresAtMs(body.access_token);
  const expiresIn = typeof body.expires_in === "number"
    ? body.expires_in
    : (expiresAtMs ? Math.max(1, Math.floor((expiresAtMs - nowMs) / 1000)) : 3600);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : refreshToken,
    expiresIn,
    tokenType: body.token_type || "DPoP",
  };
}

export function cursorConnectTrailerError(payload) {
  if (!payload || payload.length === 0) return null;
  let buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try { buf = zlib.gunzipSync(buf); } catch { return null; }
  }
  const text = buf.toString("utf8").trim();
  if (!text.startsWith("{")) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  const err = parsed?.error;
  if (!err || typeof err !== "object") return null;
  const debug = err.details?.[0]?.debug || {};
  const code = debug.error || err.code || "";
  const detail = debug.details?.detail || debug.details?.title || "";
  const message = [code, detail].filter((part) => part && part !== "Error").join(": ")
    || (err.message && err.message !== "Error" ? err.message : "")
    || code;
  if (!message) return null;
  return {
    message,
    auth: code === "ERROR_NOT_LOGGED_IN" || err.code === "unauthenticated",
  };
}
