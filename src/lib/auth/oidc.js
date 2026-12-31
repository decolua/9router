import crypto from "node:crypto";
import dns from "node:dns";
import { Agent, fetch as directFetch } from "undici";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { assertPublicUrl, assertPublicUrlResolved } from "@/shared/utils/ssrfGuard.js";
import { getSettings, isLegacyOidcIssuer, isOidcConfigured, OIDC_MODES } from "../db/repos/settingsRepo.js";

export { isOidcConfigured };

export const OIDC_COOKIE_NAMES = {
  state: "oidc_state",
  nonce: "oidc_nonce",
  verifier: "oidc_code_verifier",
};

export const DEFAULT_SCOPES = "openid profile email";
const DEFAULT_LOGIN_LABEL = "Sign in with OIDC";
const OIDC_TIMEOUT_MS = 10_000;
const OIDC_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TRUST_ERROR = "OIDC requires HTTPS and a public address. For internal SSO, the server administrator must approve each exact origin in OIDC_TRUSTED_ORIGINS.";

export class OidcConfigError extends Error {}

// Only the server operator can grant private-network access, never a dashboard request.
const trustedOrigins = new Set();
for (const entry of (process.env.OIDC_TRUSTED_ORIGINS || "").split(/[,\s]+/).filter(Boolean)) {
  if (!/^https?:\/\/[^/?#@*\\]+\/?$/i.test(entry) || !URL.canParse(entry)) {
    console.warn("Ignoring invalid origin in OIDC_TRUSTED_ORIGINS");
    continue;
  }
  trustedOrigins.add(new URL(entry).origin);
}

function parseOidcUrl(value, issuer = false) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s\\#]/.test(value) ||
      (issuer && value.includes("?")) || !URL.canParse(value)) {
    throw new OidcConfigError("Invalid OIDC URL.");
  }
  const url = new URL(value);
  if (url.username || url.password) throw new OidcConfigError("OIDC URLs cannot contain credentials.");
  return url;
}

async function publicOnly(url, issuer) {
  const approved = trustedOrigins.has(url.origin);
  if (approved && trustedOrigins.has(issuer.origin)) return false;
  if ((url.origin === issuer.origin || approved) && await isLegacyOidcIssuer(issuer)) return false;
  if (url.protocol !== "https:") throw new OidcConfigError(TRUST_ERROR);
  return true;
}

async function checkEndpoint(url, issuer) {
  if (!await publicOnly(url, issuer)) return;
  try {
    await assertPublicUrlResolved(url.href);
  } catch {
    throw new OidcConfigError(TRUST_ERROR);
  }
}

// Check the actual socket addresses as well as the preflight lookup.
function publicLookup(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length) return callback(new Error("OIDC host did not resolve"));
    try {
      for (const { address, family } of addresses) {
        assertPublicUrl(`https://${family === 6 ? `[${address}]` : address}`);
      }
    } catch {
      return callback(new OidcConfigError(TRUST_ERROR));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

const publicAgent = new Agent({ connect: { lookup: publicLookup }, maxResponseSize: OIDC_MAX_RESPONSE_BYTES });
const trustedAgent = new Agent({ maxResponseSize: OIDC_MAX_RESPONSE_BYTES });

async function fetchOidc(url, issuerUrl, init = {}) {
  const endpoint = parseOidcUrl(url);
  const issuer = parseOidcUrl(issuerUrl, true);
  const external = await publicOnly(endpoint, issuer);
  if (external) assertPublicUrl(endpoint.href);
  return directFetch(endpoint.href, {
    ...init,
    dispatcher: external ? publicAgent : trustedAgent,
    redirect: "error",
    cache: "no-store",
    signal: init.signal || AbortSignal.timeout(OIDC_TIMEOUT_MS),
  });
}

function trimTrailingSlashes(value) {
  return (value || "").trim().replace(/\/+$/, "");
}

export function assertOidcClientBinding(settings, issuerUrl, clientId) {
  if (trimTrailingSlashes(settings.oidcIssuerUrl) !== trimTrailingSlashes(issuerUrl) ||
      (settings.oidcClientId || "").trim() !== clientId.trim()) {
    throw new OidcConfigError("Enter the client secret again when changing the issuer URL or client ID.");
  }
}

export async function prepareOidcUpdate(body) {
  const clientFields = ["oidcIssuerUrl", "oidcClientId", "oidcClientSecret"];
  const fields = [...clientFields, "oidcScopes", "oidcLoginLabel"];
  for (const key of fields) {
    if (!Object.hasOwn(body, key)) continue;
    if (typeof body[key] !== "string") throw new OidcConfigError("Invalid OIDC settings.");
    body[key] = body[key].trim();
  }
  if (!body.oidcClientSecret) delete body.oidcClientSecret;
  if (![...clientFields, "authMode", "ssoType"].some(key => Object.hasOwn(body, key))) return;

  // A mode-only change can enable a previously saved issuer.
  const proposed = { ...await getSettings(), ...body };
  const checkIssuer = proposed.authMode !== "password" && proposed.ssoType !== "saml";
  if (body.oidcIssuerUrl || (checkIssuer && proposed.oidcIssuerUrl)) {
    const issuer = parseOidcUrl(proposed.oidcIssuerUrl.trim(), true);
    if (checkIssuer || (body.oidcIssuerUrl && body.authMode !== "password")) await checkEndpoint(issuer, issuer);
  }

  // Run against the row being updated, not a stale snapshot from before the write.
  return (current, next) => {
    if (current.oidcClientSecret && !body.oidcClientSecret) {
      assertOidcClientBinding(current, next.oidcIssuerUrl || "", next.oidcClientId || "");
    }
    if (body.oidcClientSecret && (!next.oidcIssuerUrl || !next.oidcClientId)) {
      throw new OidcConfigError("Issuer URL and client ID are required to save a client secret.");
    }
    // Preserve SSO-only when explicitly switching from the legacy SAML mode.
    if (next.authMode === "saml" && body.ssoType === "oidc") next.authMode = "sso";
    const enabled = OIDC_MODES.includes(next.authMode) && next.ssoType !== "saml";
    if (enabled && !isOidcConfigured(next)) {
      throw new OidcConfigError("Issuer URL, client ID, and client secret are required to enable OIDC.");
    }
    if ((enabled && !checkIssuer) || ((enabled || body.oidcClientSecret) &&
        (next.oidcIssuerUrl !== proposed.oidcIssuerUrl || next.oidcClientId !== proposed.oidcClientId))) {
      throw new OidcConfigError("OIDC settings changed. Reload the settings and try again.");
    }
  };
}

function normalizeScopes(value) {
  return (value || DEFAULT_SCOPES).trim() || DEFAULT_SCOPES;
}

export function getPublicOrigin(request) {
  const configuredBaseUrl =
    process.env.BASE_URL ||
    process.env.NEXT_PUBLIC_BASE_URL ||
    "";

  if (configuredBaseUrl) {
    return trimTrailingSlashes(configuredBaseUrl);
  }

  const forwardedProto = request?.headers?.get?.("x-forwarded-proto") || "";
  const forwardedHost = request?.headers?.get?.("x-forwarded-host") || "";
  const host = forwardedHost || request?.headers?.get?.("host") || "";
  if (host) {
    const protocol = (forwardedProto || new URL(request.url).protocol || "http:").replace(/:$/, "");
    return `${protocol}://${host}`.replace(/\/+$/, "");
  }

  return trimTrailingSlashes(new URL(request.url).origin);
}

export async function getOidcRuntimeConfig() {
  const settings = await getSettings();
  if (!OIDC_MODES.includes(settings.authMode) || (settings.ssoType || "oidc") !== "oidc" || !isOidcConfigured(settings)) return null;

  const issuerUrl = trimTrailingSlashes(settings.oidcIssuerUrl);
  return {
    issuerUrl,
    clientId: settings.oidcClientId.trim(),
    clientSecret: settings.oidcClientSecret.trim(),
    scopes: normalizeScopes(settings.oidcScopes),
    loginLabel: (settings.oidcLoginLabel || DEFAULT_LOGIN_LABEL).trim() || DEFAULT_LOGIN_LABEL,
  };
}

export async function fetchOidcDiscovery(issuerUrl) {
  const issuer = parseOidcUrl(issuerUrl, true);
  await checkEndpoint(issuer, issuer);
  const discoveryUrl = `${trimTrailingSlashes(issuer.href)}/.well-known/openid-configuration`;
  const res = await fetchOidc(discoveryUrl, issuerUrl);
  if (!res.ok) {
    await res.body?.cancel();
    throw new OidcConfigError("Could not load the OIDC discovery document.");
  }
  const metadata = await res.json();
  const advertised = parseOidcUrl(metadata?.issuer, true);
  if (trimTrailingSlashes(advertised.href) !== trimTrailingSlashes(issuer.href)) {
    throw new OidcConfigError("The OIDC discovery issuer does not match the configured issuer.");
  }
  // A verified issuer may publish endpoints on separate HTTPS hosts.
  const endpoints = [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri];
  await Promise.all(endpoints.map(value => checkEndpoint(parseOidcUrl(value), issuer)));
  return metadata;
}

export function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function createOidcState() {
  return crypto.randomBytes(16).toString("base64url");
}

export function createOidcNonce() {
  return crypto.randomBytes(16).toString("base64url");
}

export function buildOidcAuthorizationUrl({
  authorizationEndpoint,
  clientId,
  redirectUri,
  scopes = DEFAULT_SCOPES,
  state,
  nonce,
  codeChallenge,
}) {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", normalizeScopes(scopes));
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export async function exchangeOidcCode({
  issuerUrl,
  tokenEndpoint,
  clientId,
  clientSecret,
  code,
  redirectUri,
  codeVerifier,
}) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });

  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  const res = await fetchOidc(tokenEndpoint, issuerUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error("OIDC token exchange failed");
  }

  return data;
}

export async function probeOidcClientSecret({
  issuerUrl,
  tokenEndpoint,
  clientId,
  clientSecret,
  redirectUri,
}) {
  if (!clientSecret) {
    return {
      tested: false,
      valid: null,
      message: "No client secret was provided, so secret validation was skipped.",
    };
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code: "__oidc_test_invalid_code__",
    redirect_uri: redirectUri,
    code_verifier: "__oidc_test_invalid_verifier__",
  });

  const res = await fetchOidc(tokenEndpoint, issuerUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const data = await res.json().catch(() => ({}));
  const error = typeof data?.error === "string" ? data.error.toLowerCase() : "";
  const errorDescription = data?.error_description || data?.error || "";

  if (res.ok) {
    return {
      tested: true,
      valid: true,
      message: "Client secret was accepted by the token endpoint.",
    };
  }

  if (error === "invalid_client" || error === "unauthorized_client" || /client.*(invalid|failed|mismatch)/i.test(errorDescription)) {
    return {
      tested: true,
      valid: false,
      message: "The provider rejected the client credentials.",
    };
  }

  if (error === "invalid_grant" || error === "invalid_code" || /grant|code/i.test(errorDescription)) {
    return {
      tested: true,
      valid: true,
      message: "Client secret was accepted; the token exchange failed only because the test authorization code is invalid.",
    };
  }

  return {
    tested: true,
    valid: null,
    message: `The provider could not confirm the client secret (HTTP ${res.status}).`,
  };
}

export async function verifyOidcIdToken({
  idToken,
  issuer,
  audience,
  jwksUri,
  nonce,
}) {
  const jwks = createRemoteJWKSet(new URL(jwksUri), {
    [customFetch]: (url, init) => fetchOidc(url, issuer, init),
  });
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer,
    audience,
    nonce,
  });
  return payload;
}

export function pickOidcDisplayName(payload = {}) {
  return payload.preferred_username || payload.email || payload.name || payload.given_name || payload.sub || "OIDC user";
}

export function pickOidcEmail(payload = {}) {
  return payload.email || "";
}
