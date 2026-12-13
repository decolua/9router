// FreeBuff Code OAuth — pure HTTP device flow (no CLI needed to log in).
//
// Reverse-engineered from the freebuff CLI's open source tree (the CLI is a
// rebrand of CodebuffAI/codebuff; see cli/src/login/login-flow.ts and
// cli/src/utils/codebuff-api.ts there). The CLI's own login is NOT a standard
// OAuth device grant — it is two plain HTTP calls against the web app:
//   1. POST /api/auth/cli/code { fingerprintId }
//        → { loginUrl (freebuff.com/login?auth_code=...), fingerprintHash,
//            expiresAt, expiresInMs }
//   2. GET  /api/auth/cli/status?fingerprintId=&fingerprintHash=&expiresAt=
//        → 401 while the browser approval is pending; 200 { user } once the
//          user approves, where user = { id, email, name, authToken, ... }
// This module maps that onto 9router's standard device-code contract:
//   requestDeviceCode → POST /code, return the login URL
//   pollToken         → "authorization_pending" until /status answers with a
//                       user, then surface the real authToken.
// On success we ALSO write the CLI's credentials.json (~/.config/manicode/)
// exactly like the CLI's own saveUserCredentials does, so the CLI-backed chat
// executor keeps working without running `freebuff login` manually. The chat
// executor still needs the CLI binary on the host; the login itself no longer
// does (this is what makes the OAuth step work on any host, e.g. Railway).
import { randomUUID, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const FREEBUFF_WEB_URL = process.env.FREEBUFF_WEB_URL || "https://freebuff.com";
// The CLI stores its credentials in a fixed directory (launcher.js:
// path.join(homeDir, '.config', 'manicode')). Honor an override for tests.
const CLI_CONFIG_DIR =
  process.env.FREEBUFF_CONFIG_DIR || join(homedir(), ".config", "manicode");
const LOGIN_MAX_AGE_MS = 60 * 60 * 1000; // server grants a 1h code lifetime

// deviceCode → { fingerprintId, fingerprintHash, expiresAt, startedAt }
const pendingLogins = new Map();

// Mirrors the CLI's writeCredentialsFileAtomic: temp file + rename so a crash
// mid-write can never leave a truncated credentials.json behind.
function writeCliCredentials(user) {
  const dir = CLI_CONFIG_DIR;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, "credentials.json");
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify({ default: user }, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(tmp, target);
}

const freebuffcode = {
  config: {},
  flowType: "device_code",

  requestDeviceCode: async () => {
    // Same shape as the CLI's legacy fallback fingerprint: the server only
    // needs the id to be consistent between /code and /status for one flow.
    const fingerprintId = `codebuff-cli-${randomBytes(6).toString("base64url").substring(0, 8)}`;
    const res = await fetch(`${FREEBUFF_WEB_URL}/api/auth/cli/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fingerprintId }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.loginUrl) {
      throw new Error(
        `freebuff login-code request failed (HTTP ${res.status})${data?.error ? `: ${data.error}` : ""}`,
      );
    }

    const deviceCode = randomUUID();
    pendingLogins.set(deviceCode, {
      fingerprintId: data.fingerprintId ?? fingerprintId,
      fingerprintHash: data.fingerprintHash,
      expiresAt: data.expiresAt,
      startedAt: Date.now(),
    });

    // cli_flow mirrors the CLI's attribution param (login-flow.ts
    // withCliLoginFlow); harmless without it, kept for parity.
    let verificationUrl = data.loginUrl;
    if (!verificationUrl.includes("cli_flow=")) {
      try {
        const url = new URL(verificationUrl);
        url.searchParams.set("cli_flow", deviceCode);
        verificationUrl = url.toString();
      } catch {}
    }

    return {
      device_code: deviceCode,
      user_code: "",
      verification_uri: verificationUrl,
      verification_uri_complete: verificationUrl,
      expires_in: Math.min(
        Math.round((data.expiresInMs ?? LOGIN_MAX_AGE_MS) / 1000),
        Math.round(LOGIN_MAX_AGE_MS / 1000),
      ),
    };
  },

  pollToken: async (config, deviceCode) => {
    const session = pendingLogins.get(deviceCode);
    if (!session) {
      return { ok: true, data: { error: "access_denied", error_description: "Login session expired or unknown — start again." } };
    }
    if (Date.now() - session.startedAt > LOGIN_MAX_AGE_MS) {
      pendingLogins.delete(deviceCode);
      return { ok: true, data: { error: "access_denied", error_description: "Login window expired — start again." } };
    }

    const query = new URLSearchParams({
      fingerprintId: session.fingerprintId,
      fingerprintHash: session.fingerprintHash ?? "",
      expiresAt: String(session.expiresAt ?? ""),
    });
    let res;
    try {
      res = await fetch(`${FREEBUFF_WEB_URL}/api/auth/cli/status?${query}`);
    } catch (err) {
      return {
        ok: true,
        data: {
          error: "authorization_pending",
          error_description: `Network error while polling freebuff (${err?.message || err}) — will retry.`,
        },
      };
    }

    if (res.ok) {
      const data = await res.json().catch(() => null);
      const user = data?.user;
      if (user && typeof user === "object" && user.authToken) {
        pendingLogins.delete(deviceCode);
        // Write the CLI's credentials.json so the CLI-backed chat executor
        // finds a logged-in account without ever running `freebuff login`.
        // Best-effort: the connection itself already carries the real token.
        try {
          writeCliCredentials({
            id: user.id,
            email: user.email,
            name: user.name ?? "",
            authToken: user.authToken,
            fingerprintId: session.fingerprintId,
            fingerprintHash: session.fingerprintHash,
          });
        } catch (err) {
          console.warn("[oauth] freebuffcode: could not write CLI credentials:", err?.message || err);
        }
        return {
          ok: true,
          data: {
            access_token: user.authToken,
            email: user.email,
            displayName: user.name || user.email,
          },
        };
      }
    }

    // 401 (or any non-success) while waiting = keep polling, same as the CLI.
    return {
      ok: true,
      data: {
        error: "authorization_pending",
        error_description: "Waiting for you to approve the login in the browser.",
      },
    };
  },

  mapTokens: (data) => ({
    accessToken: data.access_token,
    tokenType: "Bearer",
    email: data.email,
    displayName: data.displayName || "FreeBuff Code",
    providerSpecificData: { cliManaged: true },
  }),
};

export default freebuffcode;
