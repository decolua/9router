import { createHash } from "crypto";
import { GOOGLE_AI_PLAN_CONFIG } from "../constants/oauth.js";
import { generateCodeChallenge } from "../utils/pkce.js";
import { generateDpopKey } from "open-sse/utils/dpop.js";
import { exchangeGoogleAiPlanCode, refreshGoogleAiPlanToken } from "open-sse/services/googleAiPlanAuth.js";
import { GOOGLE_AI_PLAN_QUOTA_SCOPE } from "open-sse/providers/registry/google-ai-plan.js";

const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const ID_TOKEN_SKEW_S = 60;

// OIDC nonce bound to this sign-in's PKCE pair: recomputable at exchange from the verifier
function nonceFromChallenge(codeChallenge) {
  return createHash("sha256").update(`nonce:${codeChallenge}`).digest("base64url");
}

// ID token arrives over TLS straight from the token endpoint, so only claims are checked (OIDC Core §3.1.3.7)
function verifyIdToken(idToken, clientId, nonce) {
  let claims;
  try {
    claims = JSON.parse(Buffer.from(String(idToken).split(".")[1] || "", "base64url").toString("utf8"));
  } catch {
    claims = null;
  }
  const valid = claims
    && GOOGLE_ISSUERS.has(claims.iss)
    && claims.aud === clientId
    && typeof claims.exp === "number" && claims.exp + ID_TOKEN_SKEW_S >= Date.now() / 1000
    && claims.nonce === nonce
    && typeof claims.sub === "string" && claims.sub;
  if (!valid) throw new Error("Google returned an unexpected identity. Sign in again.");
  return { sub: claims.sub, email: typeof claims.email === "string" ? claims.email : null };
}

const googleAiPlan = {
  config: GOOGLE_AI_PLAN_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: config.scopes.join(" "),
      access_type: "offline",
      // Google sends a refresh token only with fresh consent
      prompt: "consent",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      nonce: nonceFromChallenge(codeChallenge),
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier) => {
    // One device key per sign-in: Google binds the refresh token to it
    const key = await generateDpopKey();
    const tokens = await exchangeGoogleAiPlanCode({ code, codeVerifier, redirectUri, key });

    if (!tokens.refresh_token) throw new Error("Google didn't return a refresh token. Sign in again and approve access.");
    if (!tokens.id_token) throw new Error("Google didn't return the expected tokens. Sign in again.");
    if (!String(tokens.scope || "").split(" ").includes(GOOGLE_AI_PLAN_QUOTA_SCOPE)) {
      throw new Error("Google didn't grant access to your Google AI plan. Sign in again and approve access.");
    }
    const identity = verifyIdToken(tokens.id_token, config.clientId, nonceFromChallenge(generateCodeChallenge(codeVerifier)));

    // Refresh once right away so a bad key or proof fails now instead of an hour later
    const refreshed = await refreshGoogleAiPlanToken({
      refreshToken: tokens.refresh_token,
      providerSpecificData: { dpopJwk: key },
    });
    if (!refreshed?.accessToken) throw new Error("Google sign-in check failed (token refresh). Sign in again.");

    return {
      access_token: refreshed.accessToken,
      refresh_token: refreshed.refreshToken,
      expires_in: refreshed.expiresIn,
      scope: tokens.scope,
      email: identity.email,
      sub: identity.sub,
      dpopJwk: key,
      dpopNonce: refreshed.providerSpecificData?.dpopNonce || null,
      refreshExpiresAt: typeof tokens.refresh_token_expires_in === "number"
        ? new Date(Date.now() + tokens.refresh_token_expires_in * 1000).toISOString()
        : null,
    };
  },
  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
    email: tokens.email,
    providerSpecificData: {
      sub: tokens.sub,
      dpopJwk: tokens.dpopJwk,
      ...(tokens.dpopNonce ? { dpopNonce: tokens.dpopNonce } : {}),
      ...(tokens.refreshExpiresAt ? { refreshExpiresAt: tokens.refreshExpiresAt } : {}),
    },
  }),
};

export default googleAiPlan;
