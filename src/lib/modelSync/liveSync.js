// Daily, lightweight model sync for web-cookie, OAuth and API-key providers.
//
// Two sources, no credential guessing:
//  1. Public model catalogues declared by registry entries (modelsFetcher) —
//     no auth needed, ~20 providers.
//  2. Active providerConnections — one live model discovery per connected
//     provider, using the same PROVIDER_MODELS_CONFIG resolvers the dashboard
//     uses (including OAuth token refresh).
//
// Providers with neither a public fetcher nor a connection keep their curated
// registry models as the baseline. Everything is written to the `kv` table
// under scope `providerModelSync`; failures never delete the last good list.
// Concurrency, per-task and total budgets keep the daily pass cheap.

import REGISTRY from "open-sse/providers/registry/index.js";
import { makeKv } from "@/lib/db/helpers/kvStore.js";
import { getProviderConnections, getProviderNodes } from "@/models";
import { fetchSuggestedModelsServer, FILTERS } from "@/app/api/providers/suggested-models/filters.js";
import { PROVIDER_MODELS_CONFIG, MODELS_TIMEOUT_MS } from "./providerModelsConfig.js";
import { fetchCompatibleProviderModels } from "@/lib/compatibleProviderModels.js";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers.js";

const SCOPE = "providerModelSync";
const kv = makeKv(SCOPE);
export const TARGET_CATEGORIES = new Set(["webCookie", "oauth", "apikey"]);

const STARTUP_DELAY_MS = 10 * 60 * 1000;  // let the server boot and serve traffic first
const STARTUP_JITTER_MS = 3 * 60 * 1000;  // avoid thundering herd on simultaneous restarts
export const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CONCURRENCY = 3;
const TASK_TIMEOUT_MS = Math.min(MODELS_TIMEOUT_MS, 12000);
const TOTAL_BUDGET_MS = 4 * 60 * 1000;
const MAX_MODELS_PER_PROVIDER = 2000;

const g = globalThis;
if (!g.__modelSyncState) {
  g.__modelSyncState = {
    running: false,
    enabled: String(process.env.MODEL_AUTO_SYNC || "").toLowerCase() !== "off",
    intervalMs: Number(process.env.MODEL_AUTO_SYNC_INTERVAL_MS) > 0
      ? Number(process.env.MODEL_AUTO_SYNC_INTERVAL_MS)
      : DEFAULT_INTERVAL_MS,
    lastSync: null,
    lastResult: null,
    nextSyncAt: null,
  };
}
if (!g.__modelSyncTimer) g.__modelSyncTimer = null;
const state = g.__modelSyncState;

export function getSyncStatus() {
  const { running, enabled, intervalMs, lastSync, lastResult, nextSyncAt } = state;
  return { running, enabled, intervalMs, lastSync, lastResult, nextSyncAt };
}

function normalizeModels(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const id = typeof raw === "string" ? raw : raw?.id || raw?.model || raw?.name;
    if (!id || typeof id !== "string") continue;
    const key = id.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const item = { id: key, name: (typeof raw === "object" && (raw.name || raw.display_name || raw.displayName)) || key };
    if (typeof raw === "object") {
      if (Number(raw.contextLength) > 0) item.contextLength = Number(raw.contextLength);
      if (raw.isFree === true) item.isFree = true;
    }
    out.push(item);
    if (out.length >= MAX_MODELS_PER_PROVIDER) break;
  }
  return out;
}

function parseOpenAi(data) {
  return Array.isArray(data) ? data : (data?.data || data?.models || data?.results || []);
}

// Mirrors the config-driven branch of GET /api/providers/[id]/models.
async function fetchConfiguredModels(connection, config) {
  const token = connection.providerSpecificData?.copilotToken || connection.accessToken || connection.apiKey;
  if (!token) return { error: "No valid token found" };
  let url = config.url;
  if (config.authQuery) url += `?${config.authQuery}=${encodeURIComponent(token)}`;
  const headers = { ...(config.headers || {}) };
  if (config.authHeader && !config.authQuery) {
    headers[config.authHeader] = (config.authPrefix || "") + token;
  }
  const res = await fetch(url, {
    method: config.method || "GET",
    headers,
    body: config.body && config.method === "POST" ? JSON.stringify(config.body) : undefined,
    signal: AbortSignal.timeout(TASK_TIMEOUT_MS),
  });
  if (!res.ok) return { error: `HTTP ${res.status}` };
  const data = await res.json();
  return { models: config.parseResponse ? config.parseResponse(data) : parseOpenAi(data) };
}

async function discoverConnectionModels(connection, providerNode) {
  if (isOpenAICompatibleProvider(connection.provider) || isAnthropicCompatibleProvider(connection.provider)) {
    const node = connection.providerSpecificData?.baseUrl ? null : providerNode;
    return fetchCompatibleProviderModels(connection, node);
  }
  const config = PROVIDER_MODELS_CONFIG[connection.provider];
  if (!config) return { models: [] };
  if (typeof config.customResolver === "function") {
    return Promise.race([
      config.customResolver(connection, { signal: AbortSignal.timeout(TASK_TIMEOUT_MS) }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("models timeout")), TASK_TIMEOUT_MS).unref?.()),
    ]);
  }
  return fetchConfiguredModels(connection, config);
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms).unref?.()),
  ]);
}

async function pool(items, limit, worker, deadline) {
  let index = 0;
  const results = new Array(items.length);
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length && Date.now() < deadline) {
      const i = index++;
      try {
        results[i] = await worker(items[i]);
      } catch (err) {
        results[i] = { ok: false, error: String(err?.message || err).slice(0, 160) };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

export function syncablePublicEntries() {
  return REGISTRY.filter((r) => r?.modelsFetcher?.url && FILTERS[r.modelsFetcher.type]);
}

export async function syncAllProviderModels() {
  if (state.running) return null;
  state.running = true;
  const startedAt = Date.now();
  const deadline = startedAt + TOTAL_BUDGET_MS;
  const now = startedAt;

  try {
    const [connections, nodes] = await Promise.all([
      getProviderConnections().catch(() => []),
      getProviderNodes().catch(() => []),
    ]);
    const nodeByProvider = new Map((nodes || []).filter((n) => n?.id).map((n) => [n.id, n]));
    const registryById = new Map(REGISTRY.map((r) => [r.id, r]));
    const active = (connections || []).filter((c) => c?.provider && c.isActive !== false);

    // 1. Public catalogues (no auth) across all registry categories.
    const publicEntries = syncablePublicEntries();
    const publicResults = await pool(publicEntries, CONCURRENCY, async (entry) => {
      try {
        const models = normalizeModels(await fetchSuggestedModelsServer(entry.modelsFetcher));
        if (!models.length) throw new Error("empty public catalog");
        await kv.set(`pub:${entry.id}`, {
          id: entry.id, source: "public", category: entry.category,
          models, count: models.length, syncedAt: Date.now(), error: null,
        });
        return { id: entry.id, ok: true, count: models.length };
      } catch (err) {
        const message = String(err?.message || err).slice(0, 160);
        const prev = await kv.get(`pub:${entry.id}`, null);
        await kv.set(`pub:${entry.id}`, prev
          ? { ...prev, error: message, lastAttemptAt: Date.now() }
          : { id: entry.id, source: "public", category: entry.category, models: [], count: 0, syncedAt: now, error: message, lastAttemptAt: Date.now() });
        return { id: entry.id, ok: false, error: message };
      }
    }, deadline);

    // 2. Active connections — one discovery per connected provider, union of
    //    its active connections so multi-account setups get the full set.
    const byProvider = new Map();
    for (const c of active) {
      const arr = byProvider.get(c.provider) || [];
      arr.push(c);
      byProvider.set(c.provider, arr);
    }
    const connResults = await pool([...byProvider.entries()], CONCURRENCY, async ([provider, conns]) => {
      const found = new Map();
      let lastError = null;
      for (const conn of conns) {
        try {
          const result = await discoverConnectionModels(conn, nodeByProvider.get(provider));
          if (result?.error) lastError = result.error;
          for (const m of normalizeModels(result?.models || [])) found.set(m.id, m);
        } catch (err) {
          lastError = String(err?.message || err).slice(0, 160);
        }
      }
      if (found.size) {
        const models = [...found.values()];
        await kv.set(`conn:${provider}`, {
          id: provider, source: "connection", category: registryById.get(provider)?.category || "",
          models, count: models.length, syncedAt: Date.now(), error: lastError,
        });
        return { id: provider, ok: true, count: models.length, warning: lastError };
      }
      if (lastError) {
        const prev = await kv.get(`conn:${provider}`, null);
        if (prev) await kv.set(`conn:${provider}`, { ...prev, error: lastError, lastAttemptAt: Date.now() });
      }
      return { id: provider, ok: false, error: lastError || "no models returned" };
    }, deadline);

    // 3. Curated registry baseline for target-category providers with neither.
    const liveIds = new Set([
      ...publicResults.filter((r) => r?.ok).map((r) => `pub:${r.id}`),
      ...connResults.filter((r) => r?.ok).map((r) => `conn:${r.id}`),
    ]);
    const baselineRows = {};
    for (const r of REGISTRY) {
      if (!TARGET_CATEGORIES.has(r.category)) continue;
      if (liveIds.has(`pub:${r.id}`) || liveIds.has(`conn:${r.id}`)) continue;
      const models = normalizeModels(r.models || []);
      baselineRows[r.id] = {
        id: r.id, source: "registry", category: r.category,
        models, count: models.length, syncedAt: now, error: null,
      };
    }
    if (Object.keys(baselineRows).length) await kv.setMany(baselineRows);

    const summary = {
      startedAt,
      finishedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      public: { total: publicEntries.length, ok: publicResults.filter((r) => r?.ok).length, failed: publicResults.filter((r) => r && !r.ok).length },
      connections: { total: byProvider.size, ok: connResults.filter((r) => r?.ok).length, failed: connResults.filter((r) => r && !r.ok).length },
      registryBaseline: Object.keys(baselineRows).length,
      publicFailures: publicResults.filter((r) => r && !r.ok).map((r) => ({ id: r.id, error: r.error })),
      connectionFailures: connResults.filter((r) => r && !r.ok).map((r) => ({ id: r.id, error: r.error })),
      models: publicResults.filter((r) => r?.ok).reduce((n, r) => n + r.count, 0)
        + connResults.filter((r) => r?.ok).reduce((n, r) => n + r.count, 0),
    };
    state.lastSync = Date.now();
    state.lastResult = summary;
    console.log(`[modelSync] daily pass: ${summary.public.ok}/${summary.public.total} public, ${summary.connections.ok}/${summary.connections.total} connected, ${summary.models} live models in ${summary.durationMs}ms`);
    return summary;
  } catch (error) {
    console.log(`[modelSync] failed: ${error?.message || error}`);
    state.lastResult = { error: String(error?.message || error).slice(0, 200), finishedAt: Date.now() };
    return null;
  } finally {
    state.running = false;
  }
}

/** Read all synced provider rows (caller filters by category/source). */
export async function getAllSyncedProviders() {
  return kv.getAll();
}

/** Read the active live model list for one provider, if any. */
export async function getSyncedProviderModels(providerId) {
  if (!providerId) return null;
  const conn = await kv.get(`conn:${providerId}`, null);
  const pub = await kv.get(`pub:${providerId}`, null);
  const reg = await kv.get(providerId, null);
  return [conn, pub, reg].find((row) => row && Array.isArray(row.models) && row.models.length > 0) || conn || pub || reg;
}

/**
 * Build catalog entries for /api/models from live-synced public/connection
 * lists. Registry entries stay canonical: only IDs absent from the curated
 * table are added, so a renamed or removed built-in model is never resurrected.
 */
export async function getSyncedCatalogEntries(existingFullModels) {
  const all = await getAllSyncedProviders();
  const have = new Set(existingFullModels || []);
  const out = [];
  for (const row of Object.values(all || {})) {
    if (!row || !TARGET_CATEGORIES.has(row.category) || !Array.isArray(row.models)) continue;
    if (row.source === "registry") continue;
    const provider = row.id;
    for (const m of row.models) {
      const fullModel = `${provider}/${m.id}`;
      if (have.has(fullModel)) continue;
      have.add(fullModel);
      out.push({
        provider,
        model: m.id,
        name: m.name || m.id,
        fullModel,
        routedModel: fullModel,
        origin: "synced",
        contextLength: m.contextLength,
        isFree: m.isFree,
      });
    }
  }
  return out;
}

// Daily schedule: starts 10-13 min after boot, then every 24h (or 6h on failure).
// The timer is unref()'d so it never keeps the process alive.
export function startDailyModelSync() {
  if (g.__modelSyncTimer || !state.enabled) return;
  const schedule = (delay) => {
    state.nextSyncAt = Date.now() + delay;
    g.__modelSyncTimer = setTimeout(async () => {
      const result = await syncAllProviderModels();
      schedule(result ? state.intervalMs : RETRY_INTERVAL_MS);
    }, delay);
    g.__modelSyncTimer.unref?.();
  };
  schedule(STARTUP_DELAY_MS + Math.floor(Math.random() * STARTUP_JITTER_MS));
}
