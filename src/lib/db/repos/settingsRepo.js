import { getAdapter } from "../driver.js";
import { CUSTOM_PLUGIN_KEYS } from "@/shared/constants/pluginKeys";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { setHiddenErrorMessage } from "../../../../open-sse/utils/error.js";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || "http://localhost:8787";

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
  // Keys come from CUSTOM_PLUGIN_KEYS so a new plugin cannot be missing here;
  // this literal had five entries while six plugins existed.
  customPlugins: Object.fromEntries(
    CUSTOM_PLUGIN_KEYS.map((key) => [key, { enabled: false, models: [] }])
  ),
  requireLogin: true,
  // Custom-model editor: warn about name/owned_by that claim a vendor the
  // target model does not match. Persisted so every administrator sees the
  // same editor rather than each browser deciding for itself.
  antiProbeMetadata: true,
  requireApiKey: true,
  // Prefix minted in front of every newly created API key ("sk-" by default).
  // Validation is an exact database lookup, so changing this affects keys
  // generated from now on; keys already issued keep working.
  apiKeyPrefix: "sk-",
  // Site-wide theme is locked to materialyou across the entire UI.
  theme: "materialyou",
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
  contextPruningLevel: "full",
  semanticCacheTtlHours: 3,
  semanticCacheMaxEntries: 1000,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  customPromptEnabled: false,
  customPrompt: "",
  customPromptConfig: { active: "", presets: [] },
  reaAllowEnabled: false,
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 25000,
  pxpipeTimeoutMs: 15000,
  hideError: false,
  // OpenCode Free ships one card with two lanes; this flag picks the lane the
  // `opencode` executor uses (false = direct TLS request, true = local CLI).
  opencodeCliMode: false,
  // Per-provider user header overrides applied at dispatch: { [providerId]: { headers: {..} } }
  providerOverrides: {},
  // Vision Bridge experiment: pairs a text-only primary model with a vision
  // "eyes" model that describes incoming images as plain text.
  visionBridge: { enabled: false, pairs: [] },
  // Custom placeholder shown to clients when Hide Raw Errors is on.
  // Empty string = the built-in default wording.
  hiddenErrorMessage: "",
};

async function readRaw() {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? parseJson(row.data, {}) : {};
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}), theme: "materialyou" };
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
  // Keep the sync error-masking module var in step with the stored setting.
  setHiddenErrorMessage(merged.hiddenErrorMessage);
  return merged;
}

export async function getSettings() {
  const raw = await readRaw();
  return mergeWithDefaults(raw);
}

// Atomic read-merge-write inside transaction (prevents losing concurrent updates)
export async function updateSettings(updates) {
  const db = await getAdapter();
  let next;
  db.transaction(function () {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    next = { ...current, ...updates };
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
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
  return await readRaw();
}
