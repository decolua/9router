import https from "node:https";
import crypto from "node:crypto";
import { createProviderConnection } from "@/models";
import {
  ADCODE_USAGE_URL,
  buildAdcodeUsageHeaders,
  getAdcodeFirebaseKey,
} from "open-sse/executors/adcode.js";

const GITHUB_SESSION_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_SESSIONS = 64;
const EXCHANGE_TIMEOUT_MS = 15_000;

export const ADCODE_GITHUB_CLIENT_ID = "Ov23lienZUTAiNKAM0UV";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";

// state -> { status: "pending"|"done"|"error", deviceCode, intervalSec, expiresAt, timeout, persistFn, result }
const sessions = new Map();

function cleanupEntry(state, entry) {
  if (!entry) {
    sessions.delete(state);
    return;
  }
  if (entry.timeout) {
    clearTimeout(entry.timeout);
    entry.timeout = null;
  }
  sessions.delete(state);
}

function pruneSessions(now = Date.now()) {
  for (const [state, entry] of sessions) {
    if (!entry || now >= entry.expiresAt) {
      cleanupEntry(state, entry);
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    cleanupEntry(oldest, sessions.get(oldest));
  }
}

function httpsJsonWithTimeout(url, init = {}, timeoutMs = EXCHANGE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = init.body ? String(init.body) : "";
    const headers = { ...(init.headers || {}) };
    if (body && !headers["content-length"] && !headers["Content-Length"]) {
      headers["content-length"] = Buffer.byteLength(body);
    }

    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    const req = https.request(
      parsed,
      {
        method: init.method || "GET",
        headers,
        family: 4,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", (err) => done(reject, err));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = {};
          try {
            data = text ? JSON.parse(text) : {};
          } catch {
            data = {};
          }
          const status = res.statusCode || 0;
          done(resolve, { ok: status >= 200 && status < 300, status, data });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error("ADCode auth request timed out"));
    }, timeoutMs);
    timer.unref?.();

    req.on("error", (err) => done(reject, err));
    if (body) req.write(body);
    req.end();
  });
}

async function fetchJsonWithTimeout(url, init, timeoutMs = EXCHANGE_TIMEOUT_MS) {
  if (process.env.VITEST) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("ADCode auth request timed out")), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } finally {
      clearTimeout(timer);
    }
  }
  return httpsJsonWithTimeout(url, init, timeoutMs);
}

async function exchangeGithubAccessToken(githubAccessToken) {
  const fbKey = getAdcodeFirebaseKey();
  const { ok, status, data } = await fetchJsonWithTimeout(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=${encodeURIComponent(fbKey)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        postBody: `access_token=${encodeURIComponent(githubAccessToken)}&providerId=github.com`,
        requestUri: "http://localhost",
        returnIdpCredential: true,
        returnSecureToken: true,
      }),
    },
  );

  if (!ok || data?.errorMessage || data?.needConfirmation || !data?.refreshToken || !data?.idToken) {
    const code = data?.error?.message || data?.errorMessage || (data?.needConfirmation ? "NEED_CONFIRMATION" : `HTTP_${status}`);
    throw new Error(`ADCode Firebase GitHub exchange failed: ${code}`);
  }
  return data;
}

async function verifyAdcodeGatewayAccount(idToken) {
  const { ok, status, data } = await fetchJsonWithTimeout(ADCODE_USAGE_URL, {
    method: "GET",
    headers: buildAdcodeUsageHeaders(idToken),
  });
  if (status === 403 && data?.error?.code === "verify-account") {
    throw new Error("ADCode account is not verified yet. Please verify your email first.");
  }
  if (status === 401 || status === 403) {
    throw new Error(data?.error?.message || "ADCode token rejected by upstream.");
  }
  if (!ok) {
    return { available: false, warningStatus: status };
  }
  return data;
}

async function persistAdcodeConnection(fb, persistFn) {
  const email = fb.email || `adcode-${String(fb.localId || "").slice(0, 8)}`;
  const expiresAt = Date.now() + Math.max(60, Number(fb.expiresIn || 3600)) * 1000;
  const save = persistFn || createProviderConnection;
  const connection = await save({
    provider: "adcode",
    authType: "oauth",
    name: `ADCode (${email})`,
    email,
    apiKey: fb.refreshToken,
    accessToken: fb.idToken,
    expiresAt: new Date(expiresAt).toISOString(),
    providerSpecificData: {
      refreshToken: fb.refreshToken,
      idToken: fb.idToken,
      localId: fb.localId,
      email,
      method: "github_device",
      connectedAt: new Date().toISOString(),
    },
    testStatus: "active",
    isActive: true,
  });
  return { email, connection };
}

export async function startAdcodeGithubSession({ onComplete } = {}) {
  pruneSessions();

  const { ok, status, data } = await fetchJsonWithTimeout(GITHUB_DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: ADCODE_GITHUB_CLIENT_ID,
      scope: "read:user user:email",
    }).toString(),
  });

  if (!ok || !data?.device_code || !data?.user_code || !data?.verification_uri) {
    throw new Error(
      data?.error_description || data?.error || `Failed to start GitHub Device Flow (${status})`,
    );
  }

  const state = crypto.randomBytes(32).toString("hex");
  const expiresInMs = Math.min(
    GITHUB_SESSION_TIMEOUT_MS,
    Math.max(60, Number(data.expires_in || 900)) * 1000,
  );
  const intervalSec = Math.max(5, Number(data.interval || 5));

  const timeout = setTimeout(() => {
    cleanupEntry(state, sessions.get(state));
  }, expiresInMs);
  timeout.unref?.();

  sessions.set(state, {
    status: "pending",
    deviceCode: data.device_code,
    intervalSec,
    expiresAt: Date.now() + expiresInMs,
    timeout,
    persistFn: onComplete || null,
    result: { status: "pending" },
  });

  const verificationUriComplete =
    data.verification_uri_complete ||
    `${data.verification_uri}${data.verification_uri.includes("?") ? "&" : "?"}user_code=${encodeURIComponent(data.user_code)}`;

  return {
    state,
    method: "github",
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete,
    expiresInMs,
    intervalSec,
  };
}

export async function pollAdcodeGithubSession(state, { onComplete } = {}) {
  if (!state || typeof state !== "string") {
    return { status: "error", error: "Missing GitHub auth session state." };
  }
  const entry = sessions.get(state);
  if (!entry) {
    return { status: "error", error: "GitHub auth session not found or expired." };
  }
  if (Date.now() >= entry.expiresAt) {
    cleanupEntry(state, entry);
    return { status: "error", error: "GitHub device code expired. Please try again." };
  }
  if (entry.status !== "pending") {
    const out = entry.result ? { ...entry.result } : { status: entry.status };
    cleanupEntry(state, entry);
    return out;
  }

  const { ok, status, data } = await fetchJsonWithTimeout(GITHUB_ACCESS_TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: ADCODE_GITHUB_CLIENT_ID,
      device_code: entry.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
  });

  if (!ok) {
    return { status: "error", error: `GitHub token poll failed (${status})` };
  }

  if (data?.error === "authorization_pending") {
    return { status: "pending", intervalSec: entry.intervalSec };
  }
  if (data?.error === "slow_down") {
    entry.intervalSec = Math.min(30, Math.max(entry.intervalSec + 5, Number(data.interval || 0)));
    return { status: "pending", slowDown: true, intervalSec: entry.intervalSec };
  }
  if (data?.error) {
    cleanupEntry(state, entry);
    return { status: "error", error: data.error_description || data.error };
  }
  if (!data?.access_token) {
    return { status: "pending", intervalSec: entry.intervalSec };
  }

  try {
    const fb = await exchangeGithubAccessToken(data.access_token);
    await verifyAdcodeGatewayAccount(fb.idToken);
    const { email, connection } = await persistAdcodeConnection(
      fb,
      onComplete || entry.persistFn,
    );
    cleanupEntry(state, entry);
    return {
      status: "done",
      connectionId: connection?.id || null,
      email,
      name: connection?.name || `ADCode (${email})`,
    };
  } catch (error) {
    cleanupEntry(state, entry);
    return { status: "error", error: error?.message || "ADCode GitHub auth failed" };
  }
}

export function getAdcodeSessionStatus(state) {
  if (!state || typeof state !== "string") return { status: "unknown" };
  const entry = sessions.get(state);
  if (!entry) return { status: "unknown" };
  return { status: entry.status };
}

export function cancelAdcodeSession(state) {
  if (!state || typeof state !== "string") return false;
  const entry = sessions.get(state);
  if (!entry) return false;
  cleanupEntry(state, entry);
  return true;
}

export function clearAllAdcodeSessions() {
  for (const [state, entry] of [...sessions.entries()]) {
    cleanupEntry(state, entry);
  }
}
