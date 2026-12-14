import { createHash, randomBytes } from "crypto";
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

// Random OIDC nonce per attempt, keyed by state so the exchange can verify it.
const NONCE_TTL_MS = 10 * 60 * 1000;
const pendingNonces = new Map();

function rememberNonce(state, nonce) {
  const now = Date.now();
  for (const [key, entry] of pendingNonces) {
    if (now - entry.createdAt > NONCE_TTL_MS) pendingNonces.delete(key);
  }
  pendingNonces.set(state, { nonce, createdAt: now });
}

function takeNonce(state) {
  const entry = state ? pendingNonces.get(state) : null;
  if (entry) pendingNonces.delete(state);
  return entry?.nonce || null;
}

// Google re-issues a refresh token (and re-grants the plan scope) only with
// fresh consent. Ask for it after a short grant; omit it otherwise so a browser
// that is already signed in goes straight back to the app.
let reconsent = { required: false, email: null };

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
  buildAuthUrl: (config, redirectUri, state, codeChallenge, meta = {}) => {
    const nonce = randomBytes(32).toString("base64url");
    rememberNonce(state, nonce);
    // Re-login replacing an existing grant must always come back with a fresh
    // refresh token, so it asks consent up front instead of failing once.
    const forceConsent = reconsent.required || meta.forceConsent === "1" || meta.forceConsent === true;
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: config.scopes.join(" "),
      access_type: "offline",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      nonce,
    });
    if (forceConsent) {
      params.set("prompt", "consent");
      if (reconsent.email) params.set("login_hint", reconsent.email);
    }
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier, state) => {
    // One device key per sign-in: Google binds the refresh token to it
    const key = await generateDpopKey();
    const tokens = await exchangeGoogleAiPlanCode({ code, codeVerifier, redirectUri, key });

    if (!tokens.id_token) throw new Error("Google didn't return the expected tokens. Sign in again.");
    // Legacy attempts (process restarted between authorize and exchange) fall back
    // to the challenge-derived nonce that older builds sent.
    const nonce = takeNonce(state) || nonceFromChallenge(generateCodeChallenge(codeVerifier));
    const identity = verifyIdToken(tokens.id_token, config.clientId, nonce);

    if (!tokens.refresh_token) {
      reconsent = { required: true, email: identity.email };
      throw new Error("Google didn't return a refresh token. Sign in again and approve access.");
    }
    if (!String(tokens.scope || "").split(" ").includes(GOOGLE_AI_PLAN_QUOTA_SCOPE)) {
      reconsent = { required: true, email: identity.email };
      throw new Error("Google didn't grant access to your Google AI plan. Sign in again and approve access.");
    }
    reconsent = { required: false, email: null };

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
