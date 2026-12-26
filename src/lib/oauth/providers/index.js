// Ensure outbound fetch respects HTTP(S)_PROXY/ALL_PROXY in Node runtime
import "open-sse/index.js";

import { generatePKCE } from "../utils/pkce.js";
import { extractCodexAccountInfo, fetchKiroProfileArn } from "../providerHelpers.js";

import claude from "./claude.js";
import codex from "./codex.js";
import xai from "./xai.js";
import grokCli from "./grok-cli.js";
import muse from "./muse.js";
import geminiCli from "./gemini-cli.js";
import antigravity from "./antigravity.js";
import iflow from "./iflow.js";
import qoder from "./qoder.js";
import qoderCn from "./qoder-cn.js";
import github from "./github.js";
import kiro from "./kiro.js";
import cursor from "./cursor.js";
import kimi from "./kimi.js";
import kilocode from "./kilocode.js";
import cline from "./cline.js";
import clinepass from "./clinepass.js";
import gitlab from "./gitlab.js";
import codebuddyCn from "./codebuddy-cn.js";
import codebuddyIntl from "./codebuddy-intl.js";
import kimchi from "./kimchi.js";
import trae from "./trae.js";
import windsurf from "./windsurf.js";
import zed from "./zed.js";
import glm from "./glm.js";
import zcode from "./zcode.js";
import minimaxCode from "./minimax-code.js";
import minimaxCodeGlobal from "./minimax-code-global.js";
import nous from "./nous.js";
import freepi from "./freepi.js";
import freebuffcode from "./freebuffcode.js";
import jetbrains from "./jetbrains.js";
import chatgpt from "./chatgpt.js";
import googleAiPlan from "./google-ai-plan.js";
import opencodeConsole from "./opencode-console.js";
import opendesign from "./opendesign.js";

// Provider configurations
const PROVIDERS = {
  claude,
  codex,
  xai,
  "gcli": grokCli,
  muse,
  "gc": geminiCli,
  antigravity,
  iflow,
  qoder,
  "qdcn": qoderCn,
  github,
  kiro,
  cursor,
  kimi,
  kilocode,
  cline,
  clinepass,
  gitlab,
  "cbcn": codebuddyCn,
  "cbai": codebuddyIntl,
  kimchi,
  trae,
  windsurf,
  zed,
  glm,
  zcode,
  "mm": minimaxCode,
  "mmg": minimaxCodeGlobal,
  nous,
  freepi,
  freebuffcode,
  jetbrains,
  chatgpt,
  "google-ai-plan": googleAiPlan,
  "opencode-console": opencodeConsole,
  opendesign,
};

export { PROVIDERS };

// Re-export helpers that other files import from this path
export { extractCodexAccountInfo, fetchKiroProfileArn };

/**
 * Get provider handler
 */
export function getProvider(name) {
  // Legacy kimi-coding → kimi (dual-auth merge). freebuff-code/fbcode are the
  // dash/short aliases the executors map and the model picker use, the OAuth
  // registry only knows the bare id, so remap them here or every Connect click
  // 500s with "Unknown provider: freebuff-code".
  const key =
    name === "kimi-coding" ? "kimi"
    : name === "freebuff-code" || name === "fbcode" ? "freebuffcode"
    : name;
  const provider = PROVIDERS[key];
  if (!provider) {
    throw new Error(`Unknown provider: ${name}`);
  }
  return provider;
}

/**
 * Get all provider names
 */
export function getProviderNames() {
  return Object.keys(PROVIDERS);
}

/**
 * Generate auth data for a provider
 * @param {object} [meta] - Provider-specific metadata (e.g. gitlab clientId/baseUrl)
 */
export async function generateAuthData(providerName, redirectUri, meta) {
  const provider = getProvider(providerName);
  const config = provider.prepareConfig
    ? await provider.prepareConfig(provider.config, meta || {})
    : provider.config;
  const { codeVerifier: pkceVerifier, codeChallenge, state: pkceState } = generatePKCE(provider.pkceVerifierBytes);
  // Trae uses loginTraceID (set by prepareConfig) as the callback matcher, not PKCE state.
  const state = config.loginTraceID || pkceState;
  // Zed: codeVerifier carries the encoded RSA private key (from prepareConfig), not a PKCE verifier.
  const codeVerifier = config.privateKeyVerifier || pkceVerifier;

  let authUrl;
  if (provider.flowType === "device_code") {
    // Device code flow doesn't have auth URL upfront
    authUrl = null;
  } else if (provider.flowType === "authorization_code_pkce") {
    // Awaited: some providers resolve the client_id via Dynamic
    // Client Registration inside buildAuthUrl, so it can return a promise.
    authUrl = await provider.buildAuthUrl(config, redirectUri, state, codeChallenge, meta || {});
  } else {
    authUrl = await provider.buildAuthUrl(config, redirectUri, state, undefined, meta || {});
  }

  return {
    authUrl,
    state,
    codeVerifier,
    codeChallenge,
    redirectUri,
    flowType: provider.flowType,
    fixedPort: provider.fixedPort,
    callbackPath: provider.callbackPath || "/callback",
    // Zed: surface the system_id embedded in the sign-in URL so the frontend
    // can thread it through register-session → exchange → stored connection
    // (exchangeTokens re-runs prepareConfig, which would otherwise mint a
    // different one). Absent for every other provider - purely additive.
    ...(config.systemId ? { systemId: config.systemId } : {}),
  };
}

/**
 * Exchange code for tokens
 * @param {object} [meta] - Provider-specific metadata (e.g. gitlab clientId/baseUrl)
 */
export async function exchangeTokens(providerName, code, redirectUri, codeVerifier, state, meta) {
  const provider = getProvider(providerName);
  const config = provider.prepareConfig
    ? await provider.prepareConfig(provider.config, meta || {})
    : provider.config;

  const tokens = await provider.exchangeToken(config, code, redirectUri, codeVerifier, state, meta || {});

  let extra = null;
  if (provider.postExchange) {
    extra = await provider.postExchange(tokens);
  }

  return provider.mapTokens(tokens, extra);
}

/**
 * Request device code (for device_code flow)
 */
export async function requestDeviceCode(providerName, codeChallenge, options) {
  const provider = getProvider(providerName);
  if (provider.flowType !== "device_code") {
    throw new Error(`Provider ${providerName} does not support device code flow`);
  }
  return await provider.requestDeviceCode(provider.config, codeChallenge, options || {});
}

/**
 * Poll for token (for device_code flow)
 * @param {string} providerName - Provider name
 * @param {string} deviceCode - Device code from requestDeviceCode
 * @param {string} codeVerifier - PKCE code verifier (optional for some providers)
 * @param {object} extraData - Extra data from device code response (e.g. clientId/clientSecret for Kiro)
 */
export async function pollForToken(providerName, deviceCode, codeVerifier, extraData) {
  const provider = getProvider(providerName);
  if (provider.flowType !== "device_code") {
    throw new Error(`Provider ${providerName} does not support device code flow`);
  }

  const result = await provider.pollToken(provider.config, deviceCode, codeVerifier, extraData);

  if (result.ok) {
    const accessToken = result.data.access_token || result.data.accessToken || result.data.token;
    // For device code flows, success is only when we have an access token
    if (accessToken) {
      if (!result.data.access_token) result.data.access_token = accessToken;
      // Call postExchange to get additional data (copilotToken, userInfo, etc.)
      let extra = null;
      if (provider.postExchange) {
        try {
          extra = await provider.postExchange(result.data);
        } catch (err) {
          // The grant succeeded but post-login exchange failed (e.g. Muse key
          // mint). The device code is one-shot, so re-polling can never
          // recover - surface as fatal so the client stops and shows the error.
          console.warn(`[oauth] ${providerName} postExchange failed:`, err?.message || err);
          return { success: false, error: "exchange_failed", errorDescription: err.message, fatal: true };
        }
      }
      // Providers whose gateway fingerprints the caller (zcode) need their
      // stored device identity carried into a re-link, or the new row registers
      // as an unfamiliar device and the plan gateway answers 3012.
      if (provider.resolveExistingIdentity) {
        try {
          const identity = await provider.resolveExistingIdentity(result.data);
          if (identity) extra = { ...(extra || {}), existingIdentity: identity };
        } catch (err) {
          console.warn(`[oauth] ${providerName} resolveExistingIdentity failed:`, err?.message || err);
        }
      }
      const tokens = provider.mapTokens(result.data, extra);
      // Kiro IDC/Builder-ID tokens lack profileArn; resolve it to avoid 403
      if (providerName === "kiro" && !tokens.providerSpecificData?.profileArn) {
        const profileArn = await fetchKiroProfileArn(tokens.accessToken);
        if (profileArn) tokens.providerSpecificData.profileArn = profileArn;
      }
      return { success: true, tokens };
    } else {
      // Check if it's still pending authorization
      if (result.data.error === 'authorization_pending' || result.data.error === 'slow_down') {
        // This is not a failure, just still waiting
        return {
          success: false,
          error: result.data.error,
          errorDescription: result.data.error_description || result.data.message,
          pending: result.data.error === 'authorization_pending',
          // Some upstreams (freepi) answer with a server-side back-off instead
          // of slow_down; the poll loop must honour it or it earns a hard limit.
          ...(result.data.retry_after ? { retryAfter: result.data.retry_after } : {}),
        };
      } else {
        // Actual error
        return {
          success: false,
          error: result.data.error || 'no_access_token',
          errorDescription: result.data.error_description || result.data.message || 'No access token received'
        };
      }
    }
  }

  return {
    success: false,
    error: result.data.error || result.data.code,
    errorDescription: result.data.error_description || result.data.message,
    ...(result.data.retry_after ? { retryAfter: result.data.retry_after } : {}),
  };
}

// Run-once guard across the process lifetime
let codexBackfillDone = false;

// Backfill email + chatgpt account info for existing codex OAuth connections missing them
export async function backfillCodexEmails() {
  if (codexBackfillDone) return;
  codexBackfillDone = true;
  try {
    const { getProviderConnections, updateProviderConnection } = await import("@/lib/localDb");
    const connections = await getProviderConnections();
    const targets = connections.filter((c) => {
      if (c.provider !== "codex" || c.authType !== "oauth" || !c.idToken) return false;
      const hasEmail = !!c.email;
      const hasAccountInfo = !!c.providerSpecificData?.chatgptAccountId;
      return !hasEmail || !hasAccountInfo;
    });
    for (const conn of targets) {
      const info = extractCodexAccountInfo(conn.idToken);
      if (!info.email && !info.chatgptAccountId) continue;
      const patch = {};
      if (!conn.email && info.email) patch.email = info.email;
      if (info.chatgptAccountId || info.chatgptPlanType) {
        patch.providerSpecificData = {
          ...(conn.providerSpecificData || {}),
          chatgptAccountId: info.chatgptAccountId,
          chatgptPlanType: info.chatgptPlanType,
        };
      }
      if (Object.keys(patch).length) {
        await updateProviderConnection(conn.id, patch);
      }
    }
  } catch (err) {
    codexBackfillDone = false;
    console.log("backfillCodexEmails failed:", err?.message || err);
  }
}
