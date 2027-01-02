// Live model metadata for CodeBuddy CN/intl.
//
// The gateway's /v3/config payload is the authoritative catalog: it publishes
// every model's maxInputTokens/maxOutputTokens, image/reasoning/tool support,
// reasoning.canDisableThinking and supportedEfforts. Static tables drift, so
// this resolver refreshes the catalog per account (short TTL) and writes the
// parsed metadata into a global store that capabilities.js / thinkingLevels.js
// read synchronously through the server-installed source hooks.

import { createHash } from "node:crypto";
import {
  getCodeBuddyLegacyPublishedModels,
  getCodeBuddyLegacyAliases,
  isCodeBuddyChatModel,
  normalizeCodeBuddyModel,
  normalizeCodeBuddyModelId,
  normalizeCodeBuddyProvider,
} from "../providers/codebuddyCatalog.js";
import codebuddyCn from "../providers/registry/codebuddy-cn.js";
import codebuddyIntl from "../providers/registry/codebuddy-intl.js";

const TTL_MS = 10 * 60 * 1000;
const MAX_ACCOUNTS = 128;
const REQUEST_TIMEOUT_MS = 8000;
const GLOBAL_STORE_KEY = "__9rCodeBuddyLiveMetadata";

// /v3/config returns data.models only for CLI identities on intl (an IDE/...
// User-Agent gets HTTP 200 with productFeatures but no models field). Keep chat
// headers in providers/registry/* on IDE — this table is config discovery only.
const CODEBUDDY_CONFIG_CLIENTS = {
  "codebuddy-cn": { type: "CLI", version: "2.108.1" },
  "codebuddy-intl": { type: "CLI", version: "2.192.0" },
};

function buildConfigHeaders({ type, version }) {
  return {
    "X-Product": "SaaS",
    "User-Agent": `${type}/${version} CodeBuddy/${version}`,
    "X-IDE-Type": type,
    "X-IDE-Name": type,
    "x-requested-with": "XMLHttpRequest",
    "x-codebuddy-request": "1",
    Accept: "application/json",
  };
}

const PROVIDER_CONFIG = {
  "codebuddy-cn": {
    url: "https://copilot.tencent.com/v3/config",
    oauth: codebuddyCn.oauth,
    refreshDomain: "copilot.tencent.com",
    headers: buildConfigHeaders(CODEBUDDY_CONFIG_CLIENTS["codebuddy-cn"]),
  },
  "codebuddy-intl": {
    url: "https://www.codebuddy.ai/v3/config",
    oauth: codebuddyIntl.oauth,
    refreshDomain: "www.codebuddy.ai",
    headers: buildConfigHeaders(CODEBUDDY_CONFIG_CLIENTS["codebuddy-intl"]),
  },
};

// Keep the token refresh local to this service. Importing
// tokenRefresh/providers.js here would pull the full OAuth-provider entry (and
// through it open-sse/index.js) into the instrumentation compilation, creating
// a duplicate server chunk of the executors.
async function refreshAccessToken(providerId, refreshToken, fetchImpl) {
  const cfg = PROVIDER_CONFIG[providerId];
  if (!refreshToken || !cfg?.oauth?.refreshUrl) return null;
  try {
    const response = await fetchImpl(cfg.oauth.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": cfg.oauth.userAgent,
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": cfg.refreshDomain,
        "X-Refresh-Token": refreshToken,
        "X-Auth-Refresh-Source": "plugin",
        "X-Product": "SaaS",
      },
      body: "{}",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (payload?.code !== 0 || !payload?.data?.accessToken) return null;
    return {
      accessToken: payload.data.accessToken,
      refreshToken: payload.data.refreshToken || refreshToken,
      expiresIn: payload.data.expiresIn,
    };
  } catch {
    return null;
  }
}

function getStore() {
  if (!globalThis[GLOBAL_STORE_KEY]) {
    globalThis[GLOBAL_STORE_KEY] = {
      providers: new Map(),
      accounts: new Map(),
      refreshPromises: new Map(),
    };
  }
  return globalThis[GLOBAL_STORE_KEY];
}

function tokenKey(providerId, accessToken) {
  const digest = createHash("sha256").update(String(accessToken)).digest("hex").slice(0, 16);
  return `${providerId}:${digest}`;
}

function rememberAccount(key, result) {
  const accounts = getStore().accounts;
  if (accounts.size >= MAX_ACCOUNTS && !accounts.has(key)) {
    const oldest = accounts.keys().next().value;
    if (oldest !== undefined) accounts.delete(oldest);
  }
  accounts.set(key, { expiresAt: Date.now() + TTL_MS, result });
}

export function restoreCodeBuddyCatalog(providerId, entries) {
  const byModel = new Map();
  const aliasToModel = new Map();
  for (const entry of entries) {
    byModel.set(entry.id, entry);
    aliasToModel.set(entry.id, entry.id);
    for (const alias of entry.aliases) aliasToModel.set(alias, entry.id);
  }
  for (const [alias, id] of Object.entries(getCodeBuddyLegacyAliases(providerId))) {
    if (byModel.has(id)) aliasToModel.set(alias, id);
  }
  getStore().providers.set(providerId, { entries, byModel, aliasToModel });
}

function findCatalogEntry(providerId, model) {
  const store = getStore();
  // Never borrow another region's live catalog: CN and intl lineups and limits
  // differ. Callers fall back to each provider's own static snapshot on null.
  const catalog = store.providers.get(providerId);
  if (!catalog || catalog.byModel.size === 0) return null;
  const modelId = normalizeCodeBuddyModelId(model);
  if (!modelId) return null;
  const id = catalog.aliasToModel.get(modelId) || modelId;
  return catalog.byModel.get(id) || null;
}

async function fetchProductConfig(providerId, accessToken, fetchImpl, signal) {
  const cfg = PROVIDER_CONFIG[providerId];
  const response = await fetchImpl(cfg.url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...cfg.headers,
    },
    redirect: "error",
    signal: signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return response;
}

function refreshAccessTokenOnce(providerId, refreshToken, fetchImpl, customRefresh) {
  const pending = getStore().refreshPromises;
  const key = `${providerId}:${refreshToken}`;
  if (pending.has(key)) return pending.get(key);
  const promise = (async () => {
    try {
      return customRefresh
        ? await customRefresh(refreshToken)
        : await refreshAccessToken(providerId, refreshToken, fetchImpl);
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, promise);
  return promise;
}

/**
 * Fetch and cache the product-config catalog for one CodeBuddy connection.
 * Returns { models: [{ id, name }] } for chat models, or null on failure.
 */
export async function resolveCodeBuddyModels(conn, provider, options = {}) {
  const providerId = normalizeCodeBuddyProvider(provider || conn?.provider);
  const initialToken = conn?.accessToken || conn?.apiKey;
  if (!providerId || !initialToken) return null;

  const cfg = PROVIDER_CONFIG[providerId];
  if (!cfg) return null;

  const initialKey = tokenKey(providerId, initialToken);
  if (!options.forceRefresh) {
    const cached = getStore().accounts.get(initialKey);
    if (cached && cached.expiresAt > Date.now()) return cached.result;
  }

  const fetchImpl = options.fetchImpl || fetch;
  let accessToken = initialToken;
  let cacheKey = initialKey;

  try {
    let response = await fetchProductConfig(providerId, accessToken, fetchImpl, options.signal);
    if (!response.ok && (response.status === 401 || response.status === 403) && conn.refreshToken) {
      const refreshImpl = options.refreshImpl
        || ((refreshToken) => refreshAccessToken(providerId, refreshToken, fetchImpl));
      const refreshed = await refreshAccessTokenOnce(providerId, conn.refreshToken, fetchImpl, refreshImpl);
      if (!refreshed?.accessToken) return null;
      accessToken = refreshed.accessToken;
      cacheKey = tokenKey(providerId, accessToken);
      try {
        await options.onCredentialsRefreshed?.(refreshed);
      } catch (err) {
        options.log?.warn?.("CODEBUDDY_MODELS", `onCredentialsRefreshed failed: ${err?.message || err}`);
      }
      response = await fetchProductConfig(providerId, accessToken, fetchImpl, options.signal);
    }
    if (!response.ok) return null;

    const payload = await response.json();
    const data = payload?.data || payload;
    const rawModels = Array.isArray(data?.models) ? data.models : null;
    if (!rawModels || rawModels.length === 0) return null;

    const entries = [];
    for (const raw of rawModels) {
      if (!isCodeBuddyChatModel(raw)) continue;
      const entry = normalizeCodeBuddyModel(raw);
      if (!entry) continue;
      entries.push(entry);
    }
    // Do not wipe an existing valid catalog when the response has no usable
    // chat models (e.g. only media/default entries); let the caller fall back
    // to the next connection or the static snapshot.
    if (entries.length === 0) return null;
    restoreCodeBuddyCatalog(providerId, entries);
    const models = entries.map(({ id, name }) => ({ id, name }));
    const seen = new Set(models.map((model) => model.id));
    for (const legacy of getCodeBuddyLegacyPublishedModels(providerId)) {
      if (seen.has(legacy.id)) continue;
      seen.add(legacy.id);
      models.push({ id: legacy.id, name: legacy.name });
    }
    const result = { models, metadata: entries };
    rememberAccount(cacheKey, result);
    return result;
  } catch (err) {
    options.log?.warn?.("CODEBUDDY_MODELS", `Live catalog fetch failed: ${err?.message || err}`);
    return null;
  }
}

/**
 * Dynamic capability/level metadata for the capability resolvers. Returns null
 * when no live catalog has been fetched yet, so the static snapshot is used.
 */
export function getCodeBuddyModelMetadata(provider, model) {
  const providerId = normalizeCodeBuddyProvider(provider);
  if (!providerId) return null;
  const entry = findCatalogEntry(providerId, model);
  if (!entry) return null;
  return { caps: entry.caps, thinkingLevels: entry.thinkingLevels };
}

export function clearCodeBuddyModelCache() {
  const store = globalThis[GLOBAL_STORE_KEY];
  if (!store) return;
  store.providers.clear();
  store.accounts.clear();
  store.refreshPromises.clear();
}
