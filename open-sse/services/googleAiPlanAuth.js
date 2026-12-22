// Google AI plan (per-user quota) token endpoint client: every code exchange and
// refresh carries a DPoP proof signed by the key the grant is bound to.
import { PROVIDERS } from "../config/providers.js";
import { dedupRefresh } from "./tokenRefresh/dedup.js";
import { isDpopPrivateJwk, randomJti, sha256Base64Url, signDpopProof } from "../utils/dpop.js";

export const GOOGLE_AI_PLAN_PROVIDER = "google-ai-plan";
// Token endpoint refusals that end the grant; any other failure keeps it
const DEAD_GRANT_CODES = new Set(["invalid_grant", "unauthorized_client"]);
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

// Offset (s) from Google's clock, learned from a refused proof's Date header
let clockOffsetS = 0;

function nowS() {
  return Math.floor(Date.now() / 1000) + clockOffsetS;
}

function clientConfig() {
  const cfg = PROVIDERS[GOOGLE_AI_PLAN_PROVIDER] || {};
  return { clientId: cfg.clientId, clientSecret: cfg.clientSecret, tokenUrl: cfg.tokenUrl };
}

async function postToken(form, proof) {
  const { clientId, clientSecret, tokenUrl } = clientConfig();
  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      DPoP: proof,
    },
    body: new URLSearchParams({ ...form, client_id: clientId, client_secret: clientSecret }),
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    redirect: "error",
  });
  const text = await response.text().catch(() => "");
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const serverTime = Date.parse(response.headers.get("date") || "");
  return {
    ok: response.ok,
    status: response.status,
    json,
    error: typeof json?.error === "string" ? json.error : null,
    errorDescription: typeof json?.error_description === "string" ? json.error_description : null,
    nonce: response.headers.get("dpop-nonce") || null,
    serverTimeS: Number.isFinite(serverTime) ? Math.floor(serverTime / 1000) : null,
  };
}

function isValidTokenResponse(json) {
  return !!json && typeof json.access_token === "string" && json.access_token
    && typeof json.expires_in === "number" && json.expires_in > 0;
}

/**
 * Exchange an authorization code. The proof's jti is the code's SHA-256 (a random
 * one burns the code) and carries no nonce; a single-use code is never retried.
 */
export async function exchangeGoogleAiPlanCode({ code, codeVerifier, redirectUri, key }) {
  const proof = await signDpopProof({
    key,
    url: clientConfig().tokenUrl,
    jti: await sha256Base64Url(code),
    iat: nowS(),
  });
  const result = await postToken({
    grant_type: "authorization_code",
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
  }, proof);
  if (!result.ok || !isValidTokenResponse(result.json)) {
    throw new Error(`Google sign-in failed (${result.status} ${result.errorDescription || result.error || "invalid token response"})`);
  }
  return result.json;
}

/**
 * Redeem a refresh token with the grant's DPoP key. Retries once on `use_dpop_nonce`
 * (fresh nonce) and once on a clock-skew `invalid_dpop_proof` (Google's Date header).
 * Returns { accessToken, refreshToken, expiresIn, providerSpecificData } | { error } | null.
 */
export async function refreshGoogleAiPlanToken(credentials, log) {
  const refreshToken = credentials?.refreshToken;
  if (!refreshToken) return null;
  const psd = credentials.providerSpecificData || {};
  if (!isDpopPrivateJwk(psd.dpopJwk)) {
    log?.warn?.("TOKEN_REFRESH", "google-ai-plan: connection has no DPoP key, sign in again");
    return { error: "unrecoverable_refresh_error" };
  }

  return dedupRefresh(GOOGLE_AI_PLAN_PROVIDER, refreshToken, async () => {
    let nonce = psd.dpopNonce || undefined;
    let nonceRetried = false;
    let clockRetried = false;
    try {
      while (true) {
        const proof = await signDpopProof({ key: psd.dpopJwk, url: clientConfig().tokenUrl, jti: randomJti(), iat: nowS(), nonce });
        const result = await postToken({ grant_type: "refresh_token", refresh_token: refreshToken }, proof);
        const nextNonce = result.nonce || nonce;

        if (result.ok && isValidTokenResponse(result.json)) {
          const tokens = result.json;
          return {
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token || refreshToken,
            expiresIn: tokens.expires_in,
            providerSpecificData: {
              ...(nextNonce ? { dpopNonce: nextNonce } : {}),
              ...(typeof tokens.scope === "string" ? { scope: tokens.scope } : {}),
            },
          };
        }
        if (result.status === 400 && result.error === "use_dpop_nonce" && result.nonce && result.nonce !== nonce && !nonceRetried) {
          nonceRetried = true;
          nonce = result.nonce;
          continue;
        }
        if (result.status === 400 && result.error === "invalid_dpop_proof" && result.serverTimeS && !clockRetried) {
          clockRetried = true;
          clockOffsetS = result.serverTimeS - Math.floor(Date.now() / 1000);
          continue;
        }
        if (result.error && DEAD_GRANT_CODES.has(result.error)) {
          log?.warn?.("TOKEN_REFRESH", `google-ai-plan grant ended (${result.error}); sign in again`);
          return { error: "invalid_grant" };
        }
        log?.error?.("TOKEN_REFRESH", `google-ai-plan refresh failed (${result.status} ${result.error || ""})`);
        return null;
      }
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `google-ai-plan refresh network error: ${error?.message || error}`);
      return null;
    }
  }, log);
}
