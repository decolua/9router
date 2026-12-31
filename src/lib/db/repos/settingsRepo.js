import { randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getMeta, getMetaSync, setMetaSync } from "../helpers/metaStore.js";
import { isInternalOnlyHost } from "@/shared/utils/ssrfGuard.js";

export const OIDC_MODES = ["oidc", "sso", "both"];
const PASSWORD_SESSION_VERSION = "dashboardPasswordVersion";
const LEGACY_OIDC_ISSUER = "legacyOidcIssuer";
const PENDING_DNS = "pending:";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const LOCAL_HEADROOM_URL = "http://localhost:8787";
const APPROVED_HEADROOM_URL = "approvedHeadroomUrl";
const LOCAL_HEADROOM_DEFAULTS = new Set([LOCAL_HEADROOM_URL, "http://127.0.0.1:8787", "http://[::1]:8787"]);

export function normalizeHeadroomUrl(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!/^https?:\/\/[^/]/i.test(raw) || /[\s\\?#@]/.test(raw) || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.port === "0" || /%(?:2f|5c|00|0a|0d)/i.test(url.pathname)) return null;
  return url.href.replace(/\/+$/, "");
}

export const DEFAULT_HEADROOM_URL = normalizeHeadroomUrl(process.env.HEADROOM_URL || LOCAL_HEADROOM_URL);

export function configuredHeadroomUrl(value) {
  return value == null || value === "" ? DEFAULT_HEADROOM_URL : normalizeHeadroomUrl(value);
}

export async function approvedHeadroomUrl(value) {
  const url = configuredHeadroomUrl(value);
  if (!url || url === DEFAULT_HEADROOM_URL || LOCAL_HEADROOM_DEFAULTS.has(url)) return url;
  try {
    return await getMeta(APPROVED_HEADROOM_URL) === url ? url : null;
  } catch {
    console.error("Failed to read Headroom approval");
    return null;
  }
}

export async function approveCurrentHeadroomUrl(value) {
  const url = normalizeHeadroomUrl(value);
  if (!url) return false;
  const db = await getAdapter();
  const approved = db.transaction(() => {
    if (configuredHeadroomUrl(readRaw(db).headroomUrl) !== url) return false;
    setMetaSync(db, APPROVED_HEADROOM_URL, url);
    return true;
  });
  if (approved) db.flushSync?.();
  return approved;
}

const DEFAULT_SETTINGS = {
  cloudEnabled: false,
  tunnelEnabled: false,
  tunnelUrl: "",
  tunnelProvider: "cloudflare",
  tailscaleEnabled: false,
  tailscaleUrl: "",
  stickyRoundRobinLimit: 3,
  providerStrategies: {},
  quotaVisibility: {},
  comboStrategy: "fallback",
  comboStickyRoundRobinLimit: 1,
  comboStrategies: {},
  capacityAdapter: {
    vision: { enabled: true, roundRobin: false, models: [] },
    pdf: { enabled: false, roundRobin: false, models: [] },
    audioInput: { enabled: true, roundRobin: false, models: [] },
    videoInput: { enabled: false, roundRobin: false, models: [] },
  },
  requireLogin: true,
  requireApiKey: true,
  tunnelDashboardAccess: true,
  authMode: "password",
  ssoType: "oidc",
  oidcIssuerUrl: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid profile email",
  oidcLoginLabel: "Sign in with OIDC",
  samlEntryPoint: "",
  samlIssuer: "urn:9router:sp",
  samlCert: "",
  samlLoginLabel: "Sign in with SAML SSO",
  samlAttributeEmail: "email",
  samlAttributeName: "name",
  enableObservability: false,
  observabilityMaxRecords: 1000,
  observabilityBatchSize: 20,
  observabilityFlushIntervalMs: 5000,
  observabilityMaxJsonSize: 5,
  outboundProxyEnabled: false,
  outboundProxyUrl: "",
  outboundNoProxy: "",
  mitmRouterBaseUrl: DEFAULT_MITM_ROUTER_BASE,
  dnsToolEnabled: {},
  rtkEnabled: true,
  headroomEnabled: false,
  headroomUrl: DEFAULT_HEADROOM_URL,
  headroomCompressUserMessages: false,
  headroomTimeoutMs: 3000,
  cavemanEnabled: false,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  customPromptEnabled: false,
  customPrompt: "",
  customPromptConfig: null,
  // REA allow: replace built-in security-policy paragraphs with REA guidance.
  reaAllowEnabled: false,
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 25000,
  pxpipeTimeoutMs: 15000,
  // Per-provider user header overrides applied at dispatch: { [providerId]: { headers?: {..}, forwardClientHeaders?: boolean } }
  providerOverrides: {},
};

export function withoutPasswordInputs(settings) {
  if (!settings || (!Object.hasOwn(settings, "currentPassword") && !Object.hasOwn(settings, "newPassword"))) {
    return settings;
  }
  const { currentPassword, newPassword, ...rest } = settings;
  return rest;
}

function readRaw(db) {
  const row = db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? withoutPasswordInputs(parseJson(row.data, {})) : {};
}

export class PasswordChangedError extends Error {}

export function assertPasswordUnchanged(settings, expectedHash) {
  if ((settings.password ?? null) !== expectedHash) {
    throw new PasswordChangedError("Password changed. Please sign in again.");
  }
}

export async function getPasswordSessionVersion(expectedHash) {
  const version = await getMeta(PASSWORD_SESSION_VERSION);
  if (expectedHash !== undefined) assertPasswordUnchanged(readRaw(await getAdapter()), expectedHash);
  return version;
}

export function rotatePasswordSessions(db) {
  setMetaSync(db, PASSWORD_SESSION_VERSION, randomUUID());
}

export function rotateRestoredPasswordSessions(db, settings) {
  if ((readRaw(db).password ?? null) === (settings?.password ?? null)) return false;
  rotatePasswordSessions(db);
  return true;
}

export function isOidcConfigured(settings) {
  return [settings?.oidcIssuerUrl, settings?.oidcClientId, settings?.oidcClientSecret]
    .every(value => typeof value === "string" && value.trim());
}

function httpsIssuer(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!/^https:\/\/[^/]/i.test(raw) || /[\s\\?#]/.test(raw) || !URL.canParse(raw)) return "";
  const url = new URL(raw);
  return url.username || url.password ? "" : url.href.replace(/\/+$/, "");
}

// Record a single upgrade decision, including an empty decision for new installs.
export async function preserveLegacyOidcIssuer(db) {
  if (getMetaSync(db, LEGACY_OIDC_ISSUER) !== null) return;
  const settings = parseJson(db.get(`SELECT data FROM settings WHERE id = 1`)?.data, {});
  const active = OIDC_MODES.includes(settings?.authMode) && (settings.ssoType || "oidc") === "oidc";
  const issuer = active && isOidcConfigured(settings) ? httpsIssuer(settings.oidcIssuerUrl) : "";
  const internal = issuer && await isInternalOnlyHost(new URL(issuer).hostname);
  const value = internal === null ? PENDING_DNS + issuer : internal ? issuer : "";
  db.run(`INSERT INTO _meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO NOTHING`,
    [LEGACY_OIDC_ISSUER, value]);
}

export async function isLegacyOidcIssuer(issuer) {
  const candidate = httpsIssuer(issuer.href);
  if (!candidate) return false;
  const db = await getAdapter();
  const stored = getMetaSync(db, LEGACY_OIDC_ISSUER);
  if (stored !== PENDING_DNS + candidate) return stored === candidate;

  const internal = await isInternalOnlyHost(issuer.hostname);
  if (internal === null) return false;
  // A concurrent issuer change must win over a late DNS response.
  db.run(`UPDATE _meta SET value = ? WHERE key = ? AND value = ?`,
    [internal ? candidate : "", LEGACY_OIDC_ISSUER, stored]);
  return getMetaSync(db, LEGACY_OIDC_ISSUER) === candidate;
}

// A replacement or restore may retire the exception, never grant a new one.
export function retainLegacyOidcIssuer(db, issuerUrl) {
  const issuer = httpsIssuer(issuerUrl);
  db.run(`UPDATE _meta SET value = '' WHERE key = ? AND value NOT IN ('', ?, ?)`,
    [LEGACY_OIDC_ISSUER, issuer, PENDING_DNS + issuer]);
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (merged[key] === undefined) {
      if (
        key === "outboundProxyEnabled" &&
        typeof merged.outboundProxyUrl === "string" &&
        merged.outboundProxyUrl.trim()
      ) {
        merged[key] = true;
      } else {
        merged[key] = defVal;
      }
    }
  }
  // Switching providers can leave the legacy OIDC-only mode alongside an explicit SAML selection.
  if (merged.authMode === "oidc" && merged.ssoType === "saml") merged.authMode = "sso";
  if (merged.capacityAdapter && typeof merged.capacityAdapter === "object") {
    for (const capKey of Object.keys(merged.capacityAdapter)) {
      const entry = merged.capacityAdapter[capKey];
      if (Array.isArray(entry?.models)) {
        entry.models = entry.models.map((m) =>
          m === "oc/mimo-v2.5-free" ? "oc/mimo-v2.6-flash-free" : m
        );
      }
    }
  }
  const config = merged.customPromptConfig;
  if (!Array.isArray(config?.presets)) {
    merged.customPromptConfig = legacyPromptConfig(merged.customPrompt);
  } else {
    merged.customPrompt = config.presets.find(p => p?.name === config.active)?.system ?? "";
  }
  return merged;
}

function legacyPromptConfig(system) {
  if (typeof system !== "string" || !system) return { active: "", presets: [] };
  const name = "Default";
  return { active: name, presets: [{ name, system, pairs: [] }] };
}

export async function getSettings() {
  return mergeWithDefaults(readRaw(await getAdapter()));
}

// Atomic read-merge-write inside transaction (prevents losing concurrent updates)
export async function updateSettings(updates, validateUpdate) {
  const db = await getAdapter();
  let next;
  const passwordUpdate = Object.hasOwn(updates, "password");
  db.transaction(function () {
    const current = readRaw(db);
    next = { ...current, ...updates };
    validateUpdate?.(current, next);
    if (passwordUpdate) rotatePasswordSessions(db);
    if (current.oidcIssuerUrl !== next.oidcIssuerUrl) retainLegacyOidcIssuer(db, next.oidcIssuerUrl);
    // Legacy clients edit only the active preset's system text, never its pairs.
    if (typeof updates.customPrompt === "string" && !updates.customPromptConfig) {
      const config = current.customPromptConfig;
      const active = config?.presets?.find(p => p.name === config.active);
      if (active) active.system = updates.customPrompt;
      else next.customPromptConfig = legacyPromptConfig(updates.customPrompt);
    }
    if (next.customPromptConfig) delete next.customPrompt;
    next = withoutPasswordInputs(next);
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  if (passwordUpdate) db.flushSync?.();
  return mergeWithDefaults(next);
}

export async function isCloudEnabled() {
  const settings = await getSettings();
  return settings.cloudEnabled === true;
}

export async function getCloudUrl() {
  const settings = await getSettings();
  return (
    settings.cloudUrl ||
    process.env.CLOUD_URL ||
    process.env.NEXT_PUBLIC_CLOUD_URL ||
    ""
  );
}

export async function exportSettings() {
  return readRaw(await getAdapter());
}
