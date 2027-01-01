import { createHash } from "node:crypto";
import { SAML } from "@node-saml/node-saml";
import { makeExpiringKeys } from "../db/helpers/kvStore.js";
import { getSettings } from "../db/repos/settingsRepo.js";

export const SAML_LOGIN_TTL_SEC = 10 * 60;
const LOGIN_TTL_MS = SAML_LOGIN_TTL_SEC * 1000;
const CLOCK_SKEW_MS = 60 * 1000;
const loginKeys = makeExpiringKeys("samlLogin");

function requestKey(id) {
  return `request:${createHash("sha256").update(id).digest("hex")}`;
}

function requestCache(expectedRequestId) {
  return {
    async saveAsync(id, value) {
      const createdAt = Date.parse(value);
      if (!await loginKeys.addOnce(requestKey(id), createdAt + LOGIN_TTL_MS)) {
        throw new Error("saml_request_not_saved");
      }
      return { value, createdAt };
    },
    async getAsync(id) {
      if (expectedRequestId && id !== expectedRequestId) return null;
      const expiresAt = await loginKeys.get(requestKey(id));
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return null;
      return new Date(expiresAt - LOGIN_TTL_MS).toISOString();
    },
    // Consume the request together with the verified assertion, not during parsing.
    async removeAsync() { return null; },
  };
}

async function consumeSamlLogin(profile, expectedRequestId) {
  const assertion = profile.getAssertion?.()?.Assertion;
  const id = assertion?.$?.ID;
  const issuer = assertion?.Issuer?.[0]?._;
  if (typeof id !== "string" || !id.trim() || typeof issuer !== "string" || !issuer.trim()) {
    throw new Error("saml_invalid_assertion");
  }

  const requestId = profile.inResponseTo;
  if (expectedRequestId && requestId !== expectedRequestId) throw new Error("InResponseTo mismatch");
  const confirmations = assertion.Subject?.[0]?.SubjectConfirmation || [];
  const targets = confirmations.map((item) => item.SubjectConfirmationData?.[0]?.$).filter(Boolean);
  if (!requestId && targets.some((target) => target.InResponseTo)) throw new Error("InResponseTo mismatch");

  // Keep the single-use marker for the full signed validity window, including clock tolerance.
  const end = assertion.Conditions?.[0]?.$?.NotOnOrAfter;
  const issuedAt = Date.parse(assertion.$.IssueInstant);
  const expiresAt = (end ? Date.parse(end) : issuedAt + LOGIN_TTL_MS) + CLOCK_SKEW_MS;
  const key = createHash("sha256").update(JSON.stringify([issuer, id])).digest("hex");
  let consumed;
  try {
    consumed = await loginKeys.addOnce(`assertion:${key}`, expiresAt, {
      consumeKey: requestId ? requestKey(requestId) : null,
      durable: true,
    });
  } catch (cause) {
    throw new Error("saml_storage_unavailable", { cause });
  }
  if (!consumed) throw new Error("saml_invalid_or_used_response");
}

/**
 * Formats a raw Base64 string or unformatted X.509 certificate into standard PEM format.
 * @param {string} certStr
 * @returns {string}
 */
export function formatX509Certificate(certStr) {
  if (!certStr || typeof certStr !== "string") return "";
  const clean = certStr
    .replace(/-----BEGIN CERTIFICATE-----/gi, "")
    .replace(/-----END CERTIFICATE-----/gi, "")
    .replace(/[^A-Za-z0-9+/=]/g, "");

  if (!clean) return "";

  const lines = clean.match(/.{1,64}/g) || [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----`;
}

/**
 * Checks whether SAML configuration has essential parameters (entryPoint & cert).
 * @param {object} settings
 * @returns {boolean}
 */
export function isSamlConfigured(settings) {
  return Boolean(settings?.samlEntryPoint && settings?.samlCert);
}

export async function getSamlRuntimeConfig() {
  const settings = await getSettings();
  const configured = isSamlConfigured(settings);
  // Switching login methods keeps the previous SAML configuration on disk.
  const enabled = configured && settings.ssoType === "saml" &&
    ["sso", "saml", "both"].includes(settings.authMode);
  return { configured, enabled, settings };
}

/**
 * Creates a configured `@node-saml/node-saml` SAML instance with security defaults.
 * @param {object} settings
 * @param {string} origin
 * @returns {SAML}
 */
const DUMMY_FALLBACK_CERT =
  "-----BEGIN CERTIFICATE-----\nMIIC...DUMMY...\n-----END CERTIFICATE-----";

function trimTrailingSlashes(str) {
  return (str || "").replace(/\/+$/, "");
}

/**
 * Resolves the public Base URL / Origin for SAML requests.
 * Respects settings.baseUrl, process.env.BASE_URL, x-forwarded-proto, and x-forwarded-host.
 * @param {Request} request
 * @param {object} settings
 * @returns {string}
 */
export function getSamlBaseUrl(request, settings) {
  const configuredBaseUrl =
    (settings?.baseUrl || "").trim() ||
    process.env.BASE_URL ||
    process.env.NEXT_PUBLIC_BASE_URL ||
    "";

  if (configuredBaseUrl) {
    return trimTrailingSlashes(configuredBaseUrl);
  }

  if (request) {
    const forwardedProto = request?.headers?.get?.("x-forwarded-proto") || "";
    const forwardedHost = request?.headers?.get?.("x-forwarded-host") || "";
    const host = forwardedHost || request?.headers?.get?.("host") || "";
    if (host) {
      const protocol = (forwardedProto || new URL(request.url).protocol || "http:").replace(/:$/, "");
      return `${protocol}://${host}`.replace(/\/+$/, "");
    }
    if (request.url) {
      return trimTrailingSlashes(new URL(request.url).origin);
    }
  }

  return "http://localhost:20128";
}

export function createSamlInstance(settings, origin, expectedRequestId) {
  const cert = formatX509Certificate(settings?.samlCert || "") || DUMMY_FALLBACK_CERT;
  const callbackUrl = `${origin}/api/auth/saml/acs`;
  return new SAML({
    entryPoint: settings?.samlEntryPoint || "https://example.com/sso",
    issuer: settings?.samlIssuer || "urn:9router:sp",
    idpCert: cert,
    cert: cert,
    callbackUrl: callbackUrl,
    acceptedClockSkewMs: CLOCK_SKEW_MS,
    wantAssertionsSigned: true,
    validateInResponseTo: expectedRequestId ? "always" : "ifPresent",
    requestIdExpirationPeriodMs: LOGIN_TTL_MS,
    cacheProvider: requestCache(expectedRequestId),
  });
}

/**
 * Builds SAML AuthnRequest redirect URL and returns { authorizeUrl, requestId }.
 * @param {Request} request
 * @param {object} settings
 * @returns {Promise<{ authorizeUrl: string, requestId: string }>}
 */
export async function buildSamlAuthorizeUrl(request, settings) {
  const origin = getSamlBaseUrl(request, settings);
  const samlInstance = createSamlInstance(settings, origin);

  const xml = await samlInstance.generateAuthorizeRequestAsync(false, false);
  const match = xml.match(/ID="([^"]+)"/);
  const requestId = match ? match[1] : "";

  const authorizeUrl = await samlInstance._requestToUrlAsync(xml, null, "authorize", {});

  return { authorizeUrl, requestId };
}

/**
 * Validates SAML POST response from IdP ACS callback and returns user profile.
 * @param {Request} request
 * @param {object} body - Parsed form body or object containing SAMLResponse
 * @param {string} expectedRequestId - Request ID stored in saml_state cookie
 * @param {object} settings
 * @returns {Promise<object>}
 */
export async function validateSamlResponse(request, body, expectedRequestId, settings) {
  if (!settings?.samlCert) {
    throw new Error("IdP X.509 Certificate (samlCert) is missing or not configured");
  }

  const origin = getSamlBaseUrl(request, settings);
  const samlInstance = createSamlInstance(settings, origin, expectedRequestId);

  const container = typeof body === "object" && body !== null ? body : { SAMLResponse: body };
  const rawSamlResponse = container.SAMLResponse;

  if (!rawSamlResponse) {
    throw new Error("Missing SAMLResponse parameter in assertion POST body");
  }

  let result;
  try {
    result = await samlInstance.validatePostResponseAsync({ SAMLResponse: rawSamlResponse });
  } catch (error) {
    if (error.message?.startsWith("InResponseTo ")) throw new Error("InResponseTo mismatch", { cause: error });
    throw error;
  }
  const profile = result?.profile;
  // A successful parse can also represent a logout or a response without an assertion.
  if (result?.loggedOut !== false || !profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new Error("saml_invalid_assertion");
  }

  await consumeSamlLogin(profile, expectedRequestId);
  return profile;
}

/**
 * Generates standard SP XML Metadata.
 * @param {string} origin
 * @param {object} settings
 * @returns {string}
 */
export function generateSamlMetadata(origin, settings) {
  const samlInstance = createSamlInstance(settings, origin);
  return samlInstance.generateServiceProviderMetadata();
}

/**
 * Extracts email claim from SAML profile assertion.
 * @param {object} profile
 * @param {object} settings
 * @returns {string}
 */
export function pickSamlEmail(profile = {}, settings = {}) {
  if (!profile) return "";

  const emailKeys = [
    "email",
    "emailAddress",
    "mail",
    "nameID",
    "nameId",
    "upn",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn",
  ];

  if (settings.samlAttributeEmail) emailKeys.unshift(settings.samlAttributeEmail);

  for (const claims of [profile, profile.attributes]) {
    if (!claims || typeof claims !== "object") continue;
    for (const key of emailKeys) {
      if (!Object.hasOwn(claims, key)) continue;
      const claim = claims[key];
      const value = Array.isArray(claim) ? claim[0] : claim;
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }

  return "";
}

/**
 * Extracts display name claim from SAML profile assertion.
 * @param {object} profile
 * @param {object} settings
 * @returns {string}
 */
export function pickSamlDisplayName(profile = {}, settings = {}) {
  if (!profile) return "";

  // 1. Configured custom attribute
  const customAttr = settings.samlAttributeName;
  if (customAttr && profile[customAttr]) {
    const val = profile[customAttr];
    return Array.isArray(val) ? val[0] : String(val);
  }

  // 2. Common name claims
  const nameKeys = [
    "displayName",
    "name",
    "cn",
    "commonName",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  ];

  for (const key of nameKeys) {
    if (profile[key]) {
      const val = profile[key];
      return Array.isArray(val) ? val[0] : String(val);
    }
  }

  // 3. Combined givenName + surname
  if (profile.givenName || profile.sn || profile.surname) {
    const given = profile.givenName || "";
    const surname = profile.sn || profile.surname || "";
    const combined = `${given} ${surname}`.trim();
    if (combined) return combined;
  }

  // 4. Fallback to email
  return pickSamlEmail(profile, settings);
}
