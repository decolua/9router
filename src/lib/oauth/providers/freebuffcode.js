// FreeBuff Code OAuth — device flow backed by the freebuff CLI itself.
//
// The CLI's own login IS a device flow: `freebuff login` prints
// https://freebuff.com/login?auth_code=...&cli_flow=... and waits until the
// user approves in the browser, then stores credentials on the host
// (~/.config/manicode/). This module drives that flow over a pty
// (`script -qfc "freebuff login" /dev/null`) and maps its completion into the
// standard device-code contract:
//   requestDeviceCode → capture + return the login URL
//   pollToken         → "authorization_pending" while waiting, success once
//                       the output shows "✓ Logged in as <name> (<email>)"
// The issued access_token is a marker ("freebuff-cli-managed") — the chat
// executor talks to the CLI binary, which uses its own stored credentials.
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BINARY_CANDIDATES = [
  "/data/home/.config/manicode/freebuff",
  `${process.env.HOME || "/data/home"}/.config/manicode/freebuff`,
  "freebuff",
];
const LOGIN_URL_MARKER = "https://freebuff.com/login?auth_code=";
const LOGIN_URL_TIMEOUT_MS = 60000;
const LOGIN_MAX_AGE_MS = 600000;

// deviceCode → { child, exited, getOutput }
const pendingLogins = new Map();

function resolveBinary() {
  for (const candidate of BINARY_CANDIDATES) {
    if (candidate === "freebuff" || existsSync(candidate)) return candidate;
  }
  return null;
}

function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
}

const freebuffcode = {
  config: {},
  flowType: "device_code",

  requestDeviceCode: async () => {
    const binary = resolveBinary();
    if (!binary) {
      throw new Error("freebuff CLI not found on host — install with `npm i -g freebuff`");
    }
    const child = spawn("script", ["-qfc", `${binary} login`, "/dev/null"], {
      cwd: mkdtempSync(join(tmpdir(), "freebuff-login-")),
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (c) => { output += c.toString("utf8"); });
    child.stderr.on("data", (c) => { output += c.toString("utf8"); });
    const deviceCode = crypto.randomUUID();
    const session = { child, exited: false, getOutput: () => output };
    child.on("exit", () => { session.exited = true; });
    // A spawn failure (ENOENT on `script`, etc.) emits "error", not "exit" —
    // without this the wait loop would spin until the timeout instead of
    // failing fast with the reason.
    child.on("error", (err) => {
      session.exited = true;
      session.spawnError = err?.message || String(err);
    });
    pendingLogins.set(deviceCode, session);

    const debugTail = () => {
      const tail = stripAnsi(output).trim().slice(-400);
      return session.spawnError
        ? `${session.spawnError}${tail ? ` — CLI output: ${tail}` : ""}`
        : tail || "(no output)";
    };

    const start = Date.now();
    while (!stripAnsi(output).includes(LOGIN_URL_MARKER)) {
      if (session.exited) {
        pendingLogins.delete(deviceCode);
        throw new Error(`freebuff login exited before printing a login URL — ${debugTail()}`);
      }
      if (Date.now() - start > LOGIN_URL_TIMEOUT_MS) {
        pendingLogins.delete(deviceCode);
        try { child.kill("SIGKILL"); } catch {}
        throw new Error(`freebuff login did not print a login URL in time — CLI output: ${debugTail()}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    const url = stripAnsi(output).match(/https:\/\/freebuff\.com\/login\?auth_code=[A-Za-z0-9_-]+&cli_flow=[a-f0-9-]+/)?.[0];
    if (!url) {
      pendingLogins.delete(deviceCode);
      try { child.kill("SIGKILL"); } catch {}
      throw new Error("freebuff login URL could not be parsed");
    }
    session.url = url;
    return {
      device_code: deviceCode,
      user_code: "",
      verification_uri: url,
      verification_uri_complete: url,
      expires_in: Math.round(LOGIN_MAX_AGE_MS / 1000),
    };
  },

  pollToken: async (config, deviceCode) => {
    const session = pendingLogins.get(deviceCode);
    if (!session) {
      return { ok: true, data: { error: "access_denied", error_description: "Login session expired or unknown — start again." } };
    }
    if (Date.now() - (session.startedAt ?? (session.startedAt = Date.now())) > LOGIN_MAX_AGE_MS) {
      pendingLogins.delete(deviceCode);
      try { session.child.kill("SIGKILL"); } catch {}
      return { ok: true, data: { error: "access_denied", error_description: "Login window expired — start again." } };
    }

    const text = stripAnsi(session.getOutput());
    const loggedIn = text.match(/✓ Logged in as (.*?) \(([^)]+)\)/);
    if (loggedIn) {
      pendingLogins.delete(deviceCode);
      try { session.child.kill("SIGKILL"); } catch {}
      return {
        ok: true,
        data: {
          access_token: "freebuff-cli-managed",
          email: loggedIn[2].trim(),
          displayName: loggedIn[1].trim(),
        },
      };
    }
    if (session.exited) {
      pendingLogins.delete(deviceCode);
      return { ok: true, data: { error: "access_denied", error_description: "Login ended without success — start again." } };
    }
    return { ok: true, data: { error: "authorization_pending", error_description: "Waiting for you to approve the login in the browser." } };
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
