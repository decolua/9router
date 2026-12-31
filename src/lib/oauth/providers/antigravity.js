import { createHash } from "crypto";
import { setTimeout as delay } from "timers/promises";
import { ANTIGRAVITY_CONFIG, getOAuthClientMetadata } from "../constants/oauth.js";
import { generateCodeChallenge } from "../utils/pkce.js";
import { ANTIGRAVITY_AICODE_SCOPE } from "open-sse/providers/registry/antigravity.js";
import {
  ANTIGRAVITY_ONBOARD_ATTEMPTS,
  ANTIGRAVITY_ONBOARD_POLL_MS,
  ANTIGRAVITY_ONBOARD_TIMEOUT_MS,
} from "open-sse/config/appConstants.js";

const LOGIN_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_LOGINS = 256;
const pendingLogins = new Map();
const MAX_TOKEN_LIFETIME_S = 24 * 60 * 60;
const MAX_OPERATION_NAME_LENGTH = 512;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const LOCAL_PROJECTS = new Set(["default-cli-project", "outside-of-project", "agy-sobi-project"]);
const TIER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const TIER_DENIALS = new Set([
  "DASHER_USER", "INELIGIBLE_ACCOUNT", "NON_USER_ACCOUNT", "RESTRICTED_AGE", "RESTRICTED_NETWORK",
  "UNKNOWN_LOCATION", "UNSUPPORTED_CLIENT", "UNSUPPORTED_LOCATION", "VALIDATION_REQUIRED",
]);
const PROJECT_ERROR = "Antigravity did not confirm a valid Google Cloud project. Check your account in Antigravity and sign in again.";
const ELIGIBILITY_ERROR = "Google did not confirm Antigravity access for this account, plan or region.";

async function requestGoogle(url, options, action) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(ANTIGRAVITY_ONBOARD_TIMEOUT_MS),
    ...options,
    redirect: "error",
  });
  // Never forward Google response bodies to the dashboard or OAuth logs.
  if (!response.ok) throw new Error(`Antigravity ${action} failed (HTTP ${response.status}).`);
  const data = await response.json().catch(() => {
    throw new Error(`Invalid Google response during Antigravity ${action}.`);
  });
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error != null) {
    throw new Error(`Google could not complete Antigravity ${action}.`);
  }
  return data;
}

function readProjectId(data) {
  const project = data?.cloudaicompanionProject ?? data?.cloudaicompanion_project ?? data?.projectId ?? data?.project;
  if (project == null || project === "") return "";
  const value = typeof project === "string" ? project : project.id;
  if (typeof value !== "string") throw new Error(PROJECT_ERROR);
  const id = value.trim().replace(/^projects\//i, "");
  if (!PROJECT_ID.test(id) || LOCAL_PROJECTS.has(id)) throw new Error(PROJECT_ERROR);
  return id;
}

function tierId(tier) {
  return typeof tier?.id === "string" && TIER_ID.test(tier.id) ? tier.id : "";
}

function loginTier(data) {
  const paid = tierId(data.paidTier ?? data.paid_tier);
  const current = tierId(data.currentTier ?? data.current_tier);
  const allowed = data.allowedTiers ?? data.allowed_tiers ?? [];
  if (!Array.isArray(allowed)) throw new Error(ELIGIBILITY_ERROR);
  const fallback = allowed.find(tier => (tier?.isDefault === true || tier?.is_default === true) && tierId(tier));
  return { paid, selected: paid || current || tierId(fallback) };
}

function checkEligibility(data, selected) {
  if (data.projectValidationError != null || data.project_validation_error != null) throw new Error(PROJECT_ERROR);
  for (const key of ["ineligibleTiers", "ineligible_tiers"]) {
    if (!Object.hasOwn(data, key)) continue;
    if (!Array.isArray(data[key])) throw new Error(ELIGIBILITY_ERROR);
    for (const entry of data[key]) {
      const id = entry?.tierId ?? entry?.tier_id;
      const reason = entry?.reasonCode ?? entry?.reason_code;
      // Only an explicit, understood refusal for a different tier can be ignored.
      if (!selected || typeof id !== "string" || !TIER_ID.test(id) || id.toLowerCase() === selected.toLowerCase()
        || !TIER_DENIALS.has(reason) || (entry.tier_id !== undefined && entry.tier_id !== id)
        || (entry.reason_code !== undefined && entry.reason_code !== reason)) {
        throw new Error(ELIGIBILITY_ERROR);
      }
    }
  }
}

function operationUrl(name) {
  if (typeof name !== "string" || name.length > MAX_OPERATION_NAME_LENGTH) throw new Error(PROJECT_ERROR);
  const { apiVersion, onboardUserEndpoint } = ANTIGRAVITY_CONFIG;
  const parts = name.replace(/^\//, "").split("/");
  if (parts[0] === apiVersion) parts.shift();
  if (!parts.length || parts[0] === apiVersion || parts.some(part => !/^[\w.:~-]+$/.test(part) || part === "." || part === "..")) {
    throw new Error(PROJECT_ERROR);
  }
  return new URL(`/${apiVersion}/${parts.join("/")}`, onboardUserEndpoint).href;
}

async function onboardProject(headers, metadata, selected) {
  if (!selected) throw new Error(ELIGIBILITY_ERROR);
  const signal = AbortSignal.timeout(ANTIGRAVITY_ONBOARD_TIMEOUT_MS);
  let operation = await requestGoogle(ANTIGRAVITY_CONFIG.onboardUserEndpoint, {
    method: "POST", headers, signal, body: JSON.stringify({ tierId: selected, metadata }),
  }, "project setup");
  if (operation.done !== true) {
    const url = operationUrl(operation.name);
    for (let attempt = 0; attempt < ANTIGRAVITY_ONBOARD_ATTEMPTS && operation.done !== true; attempt++) {
      await delay(ANTIGRAVITY_ONBOARD_POLL_MS, undefined, { signal });
      operation = await requestGoogle(url, { headers, signal }, "project setup");
    }
  }
  if (operation.done !== true) throw new Error("Antigravity project setup is still in progress. Try again later.");
  const projectId = readProjectId(operation.response);
  if (!projectId) throw new Error(PROJECT_ERROR);
  checkEligibility(operation.response, selected);
  return projectId;
}

async function resolveProject(headers) {
  const metadata = getOAuthClientMetadata();
  const load = (projectId) => requestGoogle(ANTIGRAVITY_CONFIG.loadCodeAssistEndpoint, {
    method: "POST", headers,
    body: JSON.stringify({ metadata, mode: ANTIGRAVITY_CONFIG.eligibilityMode, cloudaicompanionProject: projectId }),
  }, "account eligibility check");
  const first = await load();
  const { paid, selected } = loginTier(first);
  checkEligibility(first, selected);
  const projectId = readProjectId(first);
  if (!projectId) return onboardProject(headers, metadata, selected);
  if (paid) return projectId;

  // Some accounts only return their plan on a project-specific lookup. Free plans are valid.
  const confirmed = await load(projectId);
  const confirmedTier = loginTier(confirmed).selected || selected;
  if (confirmedTier !== selected) checkEligibility(first, confirmedTier);
  checkEligibility(confirmed, confirmedTier);
  const confirmedId = readProjectId(confirmed);
  if (confirmedId && confirmedId !== projectId) throw new Error(PROJECT_ERROR);
  return projectId;
}

const antigravity = {
  config: ANTIGRAVITY_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    if (!state || !codeChallenge) throw new Error("Missing Antigravity sign-in challenge.");
    const now = Date.now();
    for (const [key, login] of pendingLogins) {
      if (login.expiresAt > now) break;
      pendingLogins.delete(key);
    }
    if (pendingLogins.size >= MAX_PENDING_LOGINS) throw new Error("Too many pending Antigravity sign-ins. Try again later.");
    pendingLogins.set(state, { redirectUri, codeChallenge, expiresAt: now + LOGIN_TTL_MS });
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scopes.join(" "),
      state,
      access_type: "offline",
      prompt: "consent",
      code_challenge: codeChallenge,
      code_challenge_method: config.codeChallengeMethod,
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier, state) => {
    const login = pendingLogins.get(state);
    if (!login || login.expiresAt <= Date.now() || login.redirectUri !== redirectUri
      || typeof code !== "string" || !code.trim() || typeof codeVerifier !== "string"
      || !/^[\w.~-]{43,128}$/.test(codeVerifier) || generateCodeChallenge(codeVerifier) !== login.codeChallenge) {
      throw new Error("Invalid or expired Antigravity sign-in session. Start sign-in again.");
    }
    pendingLogins.delete(state);
    const tokens = await requestGoogle(config.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }),
    }, "token exchange");
    if (typeof tokens.access_token !== "string" || !tokens.access_token.trim()
      || typeof tokens.refresh_token !== "string" || !tokens.refresh_token.trim()
      || !Number.isInteger(tokens.expires_in) || tokens.expires_in < 1 || tokens.expires_in > MAX_TOKEN_LIFETIME_S) {
      throw new Error("Google did not return valid offline access. Sign in again and approve access.");
    }
    return tokens;
  },
  postExchange: async (tokens) => {
    const headers = { Authorization: `Bearer ${tokens.access_token}`, "x-request-source": "local" };
    const user = await requestGoogle(`${ANTIGRAVITY_CONFIG.userInfoUrl}?alt=json`, { headers }, "identity check");
    const email = typeof user.email === "string" ? user.email.trim() : "";
    if (user.verified_email !== true || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      || typeof user.id !== "string" || !/^\d{1,128}$/.test(user.id)) {
      throw new Error("Antigravity requires a verified Google account and email address.");
    }
    const accountBinding = createHash("sha256").update(`antigravity-google-subject:${user.id}`).digest("hex");
    const projectId = await resolveProject({
      ...headers,
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_CONFIG.loadCodeAssistUserAgent,
    });
    return { email, accountBinding, projectId };
  },
  mapTokens: (tokens, extra) => {
    const scope = typeof tokens.scope === "string" ? tokens.scope.trim() : "";
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresIn: tokens.expires_in,
      scope,
      email: extra.email,
      projectId: extra.projectId,
      providerSpecificData: {
        antigravityAccountBinding: extra.accountBinding,
        aicodeScopeGranted: scope.split(/\s+/).includes(ANTIGRAVITY_AICODE_SCOPE),
      },
    };
  },
};

export default antigravity;
