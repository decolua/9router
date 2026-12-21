import { WORKBUDDY_CONFIG } from "../constants/oauth.js";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";

function getCandidateTokenPaths() {
  const paths = [];
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  paths.push(join(localAppData, "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop-ai.info"));
  return paths;
}

export function readLocalWorkBuddyToken() {
  const candidates = getCandidateTokenPaths();
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const raw = readFileSync(p, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed?.auth?.accessToken) {
          return {
            accessToken: parsed.auth.accessToken,
            refreshToken: parsed.auth.refreshToken || "",
            expiresIn: parsed.auth.expiresIn || 86400,
            email: parsed.account?.email || parsed.auth?.email || "",
            nickname: parsed.account?.nickname || "WorkBuddy User",
            uid: parsed.account?.uid || "",
            filePath: p,
          };
        }
      } catch (err) {
        // continue
      }
    }
  }
  return null;
}

// WorkBuddy AI (Tencent) - Browser OAuth Polling Flow & Auto-Import
const workbuddy = {
  config: WORKBUDDY_CONFIG,
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    const response = await fetch(`${config.stateUrl}?platform=${config.platform || "workbuddy-ai"}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": config.userAgent || "CLI/2.63.2 CodeBuddy/2.63.2",
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": "www.workbuddy.ai",
        "X-No-Authorization": "true",
        "X-No-User-Id": "true",
        "X-Product": "SaaS",
      },
      body: "{}",
    });
    if (!response.ok) throw new Error(`WorkBuddy state request failed: ${await response.text()}`);
    const data = await response.json();
    if (data.code !== 0 || !data.data?.state || !data.data?.authUrl) {
      throw new Error(`WorkBuddy state error: ${data.msg || "missing state/authUrl"}`);
    }
    return {
      device_code: data.data.state,
      verification_uri: data.data.authUrl,
      user_code: "",
      interval: (config.pollInterval || 5000) / 1000,
      _isCodeBuddy: true,
    };
  },
  pollToken: async (config, deviceCode) => {
    const response = await fetch(`${config.tokenUrl}?state=${encodeURIComponent(deviceCode)}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": config.userAgent || "CLI/2.63.2 CodeBuddy/2.63.2",
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": "www.workbuddy.ai",
        "X-No-Authorization": "true",
        "X-No-User-Id": "true",
        "X-No-Enterprise-Id": "true",
        "X-No-Department-Info": "true",
        "X-Product": "SaaS",
      },
    });
    if (!response.ok) return { ok: false, data: { error: "request_failed" } };
    const data = await response.json();
    if (data.code === 0 && data.data?.accessToken) {
      return {
        ok: true,
        data: {
          access_token: data.data.accessToken,
          refresh_token: data.data.refreshToken || "",
          token_type: data.data.tokenType || "Bearer",
          expires_in: data.data.expiresIn,
        },
      };
    }
    if (data.code === 11217) return { ok: true, data: { error: "authorization_pending" } };
    return { ok: false, data: { error: data.msg || "unknown_error" } };
  },
  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in || 86400,
    providerSpecificData: {},
  }),
  autoImport: readLocalWorkBuddyToken,
};

export default workbuddy;
