import { randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  CHATGPT_AGENT_NAME,
  CHATGPT_AUTHORIZE_URL,
  CHATGPT_CLIENT_ID,
  CHATGPT_FIXED_PORT,
  CHATGPT_ISSUER,
  CHATGPT_JWKS_URL,
  CHATGPT_RESOURCE,
  CHATGPT_SCOPES,
  CHATGPT_TOKEN_URL,
  hasChatGptPlanScope,
} from "open-sse/config/chatgpt.js";

// OpenAI "Sign in with ChatGPT" (SIWC) plan-usage OAuth. The client is
// registered dynamically: authorize with `dynamic_agent_client`, then exchange
// the returned `client_id` (oaiapp_…) with the code.
// The ID token is verified against OpenAI's JWKS before a connection is stored.

const jwks = createRemoteJWKSet(new URL(CHATGPT_JWKS_URL));

const ISSUED_CLIENT_ID = /^oaiapp_[A-Za-z0-9_-]+$/;

function issuedClientId(value) {
  return typeof value === "string" && ISSUED_CLIENT_ID.test(value) ? value : "";
}

function verifyClientId(returned) {
  // SIWC registers the client dynamically and returns the issued id on the
  // callback; the exchange cannot use the authorize placeholder.
  if (!returned || !/^oaiapp_[A-Za-z0-9_-]+$/.test(returned)) {
    throw new Error("ChatGPT did not return an issued client id; start sign-in again");
  }
  return returned;
}

async function verifyIdentity(idToken, clientId, nonce) {
  if (!idToken) throw new Error("ChatGPT sign-in returned no identity token");
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: CHATGPT_ISSUER,
    audience: clientId,
    algorithms: ["RS256"],
    requiredClaims: ["sub", "exp", "iat"],
  });
  if (!nonce || payload.nonce !== nonce) {
    throw new Error("ChatGPT identity validation failed; start sign-in again");
  }
  return {
    subject: payload.sub,
    email: typeof payload.email === "string" ? payload.email : undefined,
  };
}

const chatgpt = {
  config: {
    clientId: CHATGPT_CLIENT_ID,
    authorizeUrl: CHATGPT_AUTHORIZE_URL,
    tokenUrl: CHATGPT_TOKEN_URL,
    scope: CHATGPT_SCOPES,
    resource: CHATGPT_RESOURCE,
    fixedPort: CHATGPT_FIXED_PORT,
    callbackPath: "/auth/callback",
  },
  flowType: "authorization_code_pkce",
  fixedPort: CHATGPT_FIXED_PORT,
  callbackPath: "/auth/callback",

  // A retained issued client id means this is a returning sign-in: reuse that
  // registration instead of registering a new one (the nonce still binds the
  // ID token to this attempt).
  prepareConfig: async (config, meta = {}) => ({
    ...config,
    nonce: randomBytes(32).toString("base64url"),
    issuedClientId: issuedClientId(meta.clientId),
  }),

  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    const url = new URL(config.authorizeUrl);
    url.search = new URLSearchParams({
      client_id: config.issuedClientId || config.clientId,
      // The hint only applies to a fresh registration; it is ignored once the
      // account already knows this client.
      ...(config.issuedClientId ? {} : { agent_name_hint: CHATGPT_AGENT_NAME }),
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scope,
      resource: config.resource,
      state,
      nonce: config.nonce,
      code_challenge_method: "S256",
      code_challenge: codeChallenge,
    }).toString();
    return url.toString();
  },

  exchangeToken: async (config, code, redirectUri, codeVerifier, state, meta) => {
    const clientId = verifyClientId(issuedClientId(meta?.clientId) || config.issuedClientId);
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        resource: config.resource,
      }),
    });
    if (!response.ok) {
      // Token endpoint bodies can contain credentials; surface only the OAuth
      // error code/description so a rejected exchange is diagnosable.
      let detail = "";
      let errorCode = "";
      try {
        const body = await response.json();
        errorCode = typeof body?.error === "string" ? body.error : "";
        const reason = typeof body?.error_reason === "string" ? body.error_reason : "";
        const description = typeof body?.error_description === "string"
          ? body.error_description.slice(0, 200)
          : "";
        detail = [errorCode, reason, description].filter(Boolean).join(": ");
      } catch {
        // non-JSON error body — keep the status-only message
      }
      // Never log the code, client id or verifier; the redirect URI is the only
      // request field that can silently drift from the authorize call.
      console.error("[chatgpt] token exchange rejected", {
        status: response.status,
        error: detail || null,
        redirectUri,
      });
      // A rejected code cannot be exchanged twice: the browser must sign in again.
      const hint = errorCode === "invalid_grant"
        ? " The code was already used or came from an older sign-in. Start again in a new tab; this host's registration is reused."
        : " Start sign-in again.";
      const error = new Error(
        `ChatGPT token exchange failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}.${hint}`
      );
      // Callers retry a spent code once with the retained client id.
      error.code = errorCode;
      throw error;
    }
    const tokens = await response.json();
    if (!tokens?.access_token) throw new Error("ChatGPT sign-in returned no access token");
    const verified = await verifyIdentity(tokens.id_token, clientId, meta?.nonce);
    return { ...tokens, _clientId: clientId, _verified: verified };
  },

  mapTokens: (tokens) => {
    const scopes = typeof tokens.scope === "string" ? tokens.scope.split(/\s+/).filter(Boolean) : [];
    const permitted = hasChatGptPlanScope(scopes);
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      idToken: tokens.id_token,
      expiresIn: tokens.expires_in,
      email: tokens._verified?.email,
      isActive: permitted,
      lastError: permitted ? null : "ChatGPT plan usage was not authorized. Sign in again to enable it.",
      providerSpecificData: {
        issuer: CHATGPT_ISSUER,
        subject: tokens._verified?.subject || null,
        clientId: tokens._clientId,
        scopes,
        earliestRefreshAt: tokens.earliest_refresh_at ?? null,
      },
    };
  },
};

export default chatgpt;
