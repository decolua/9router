// Daily refresh of model capabilities and list prices from models.dev.
//
// Downloads the catalog, keeps only what differs from the hand-written tables,
// and writes it next to the database. Failures are swallowed on purpose: a
// stale or missing file just means those tables keep deciding on their own.

import { getProviderConnections, listCatalogProviders, readProviderCatalogs, saveProviderCatalog } from "@/lib/db/repos/connectionsRepo.js";
import { selectCatalogAccount, supportsLiveCatalog } from "@/shared/utils/selectableModels";
import fs from "node:fs";
import path from "node:path";
import { CATALOG_FILE, CATALOG_RAW_FILE, CATALOG_VERSION, invalidateCatalog, installCatalogSource } from "open-sse/providers/catalogOverride.js";

// models.dev omits special model types (e.g. TypeSafe Jev, Cloudflare Clef
// Flash, marked type=decision) from the default API response. Request all types
// so those rows reach the synced price table too.
const CATALOG_URL = "https://models.dev/api.json?type=all";
const FETCH_TIMEOUT_MS = 60000;

export const SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 60 * 1000;   // let the server boot and serve first requests
const RETRY_DELAY_MS = 30 * 60 * 1000;

const MODALITY_BY_INPUT = { image: "vision", pdf: "pdf", audio: "audioInput", video: "videoInput" };
// Ignore limit differences below this: gateways round 200000 vs 202752.
const LIMIT_TOLERANCE = 0.1;

// 9router provider id -> models.dev provider id: the same gateway under another
// name. Both halves of the catalog are stored against the local id, so this runs
// while building rather than on every lookup. Providers absent here keep whatever
// the local pattern table resolves; names that already match need no entry.
export const PROVIDER_ALIASES = {
  "github": "github-copilot",
  "glm": "zai",
  "glm-cn": "zhipuai",
  "claude": "anthropic",
  "gemini": "google",
  "kimi": "moonshotai",
  "kimi-cn": "moonshotai-cn",
  "qwen": "alibaba",
  "qwen-cn": "alibaba-cn",
  "zhipu": "zhipuai",
  "hunyuan": "tencent",
  "doubao": "volcengine",
  "cloudflare-ai": "cloudflare-workers-ai",
};

let state = { running: false, lastSync: null, lastError: null, lastResult: null, etag: null, fileVersion: null };
let timer = null;

export function getSyncState() {
  return { ...state, file: CATALOG_FILE, url: CATALOG_URL, intervalMs: SYNC_INTERVAL_MS };
}

// "zai-org/GLM-4.6V:free" -> "glm-4.6v"
function baseId(modelId) {
  const withoutVendor = modelId.includes("/") ? modelId.split("/").pop() : modelId;
  return withoutVendor.toLowerCase().split(":")[0];
}

function writeAtomic(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, contents, "utf8");
  fs.renameSync(`${file}.tmp`, file);
}

// Trimmed copy of the upstream catalog, kept for the add-models skill: same
// models, ~470KB instead of 4.3MB.
function slim(catalog) {
  const out = {};
  for (const [providerId, provider] of Object.entries(catalog)) {
    const models = {};
    for (const [modelId, model] of Object.entries(provider?.models || {})) {
      models[modelId] = {
        i: (model?.modalities?.input || []).filter((x) => x !== "text"),
        c: model?.limit?.context,
        o: model?.limit?.output,
        r: model?.reasoning || undefined,
      };
    }
    out[providerId] = models;
  }
  return out;
}

// models.dev cost (USD per 1M tokens) -> our pricing shape. A "context" tier
// (e.g. Claude Haiku 5.5 above 100K prompt tokens) becomes long_context.
export function toPricing(cost) {
  if (!cost || typeof cost !== "object") return null;
  const { input, output } = cost;
  if (!(Number.isFinite(input) && Number.isFinite(output))) return null;
  const rates = (c) => {
    const r = { input: c.input, output: c.output, reasoning: c.reasoning ?? c.output };
    if (Number.isFinite(c.cache_read)) r.cached = c.cache_read;
    if (Number.isFinite(c.cache_write)) r.cache_creation = c.cache_write;
    return r;
  };
  const pricing = rates(cost);
  const tier = (cost.tiers || []).find((t) => t?.tier?.type === "context" && Number.isFinite(t.tier.size)
    && Number.isFinite(t.input) && Number.isFinite(t.output));
  if (tier) pricing.long_context = { threshold: tier.tier.size, ...rates(tier) };
  return pricing;
}

export function build(catalog, entries) {
  // Upstream provider id -> the local ids it belongs to, taken from the registry
  // snapshot so a gateway listed upstream under another name is still filed
  // under the name requests arrive with. One upstream name can back more than one
  // local id (glm-cn and zhipu are both zhipuai) and each has to resolve; the
  // snapshot only covers the built-in registry, so an upstream provider it does
  // not mention keeps its own name.
  const localIds = new Map();
  for (const { provider } of entries) {
    const upstreamId = PROVIDER_ALIASES[provider] || provider;
    let locals = localIds.get(upstreamId);
    if (!locals) localIds.set(upstreamId, (locals = []));
    if (!locals.includes(provider)) locals.push(provider);
  }

  // Index once: the raw upstream record per provider+model for limits, and the
  // modalities each gateway declares for it.
  const byProvider = {};
  const providers = {};
  const registryIds = new Set(entries.map(({ provider }) => provider));
  // Modalities are recorded per gateway upstream and gateways disagree about the
  // same weights — some do not proxy images at all — so the key is provider +
  // model. Keying by model id alone let short ids collide across vendors: "auto",
  // "free" and "efficient" are router modes in one catalog and model names in
  // another, so a router mode inherited a stranger's vision.
  const models = {};
  // Prices are the gateway's own list price, so like limits they are keyed by
  // provider + model, filed under every local id the upstream provider backs.
  const prices = {};
  for (const [providerId, provider] of Object.entries(catalog)) {
    const locals = localIds.get(providerId) || [providerId];
    const modelsById = {};
    const seen = new Set();
    for (const [modelId, model] of Object.entries(provider?.models || {})) {
      const id = baseId(modelId);
      modelsById[id] = model;
      // A custom gateway can use this catalog ID as its public prefix even
      // though it has no built-in registry entry to compute a delta against.
      if (!registryIds.has(providerId)) {
        const { context, output } = model?.limit || {};
        const limits = {
          ...(Number.isFinite(context) && context > 0 ? { contextWindow: context } : {}),
          ...(Number.isFinite(output) && output > 0 ? { maxOutput: output } : {}),
        };
        if (Object.keys(limits).length) (providers[providerId] ||= {})[modelId] = limits;
      }
      // One entry per provider+model: several upstream ids can normalize to the
      // same model (claude-opus-4-thinking:1024, :8192, :32768 …) and must not
      // stack their modalities.
      if (seen.has(id)) continue;
      seen.add(id);
      const pricing = toPricing(model?.cost);
      if (pricing) {
        for (const local of locals) prices[`${local}:${id}`] = pricing;
        if (!locals.includes(providerId)) prices[`${providerId}:${id}`] = pricing;
      }
      const declared = {};
      for (const input of model?.modalities?.input || []) {
        const key = MODALITY_BY_INPUT[input];
        if (key) declared[key] = true;
      }
      if (Object.keys(declared).length) {
        // Filed under every local id requests arrive with, and under the upstream
        // id too: a custom provider node can carry the upstream name without
        // appearing in the registry snapshot, and nothing else would resolve for
        // it. The reader takes whichever key it is handed.
        for (const local of locals) models[`${local}:${id}`] = declared;
        if (!locals.includes(providerId)) models[`${providerId}:${id}`] = declared;
      }
    }
    byProvider[providerId] = modelsById;
  }

  // Limits belong to the gateway — each truncates differently — so only the
  // matching provider's own numbers are used, keyed by provider + model.
  for (const { provider, model, contextLength, current } of entries) {
    const alias = PROVIDER_ALIASES[provider];
    const upstream = catalog[provider] ? provider : (alias && catalog[alias] ? alias : null);
    const entry = upstream && byProvider[upstream]?.[baseId(model)];
    if (!entry) continue;

    const delta = {};
    const { context, output } = entry.limit || {};
    if (context > 0 && !contextLength
      && Math.abs(context - current.contextWindow) / current.contextWindow > LIMIT_TOLERANCE) {
      delta.contextWindow = context;
    }
    if (output > 0
      && Math.abs(output - current.maxOutput) / current.maxOutput > LIMIT_TOLERANCE) {
      delta.maxOutput = output;
    }
    if (Object.keys(delta).length) (providers[provider] || (providers[provider] = {}))[model] = delta;
  }

  // MiniMax can advertise models before the registry lists them. Their limits
  // must come from MiniMax itself: another provider publishing the same id
  // must not lend its numbers.
  const registeredMiniMax = new Set(
    entries.filter(({ provider }) => provider === "minimax").map(({ model }) => baseId(model)),
  );
  for (const [id, entry] of Object.entries(byProvider.minimax || {})) {
    if (registeredMiniMax.has(id)) continue;
    const { context, output } = entry?.limit || {};
    const limits = {};
    if (Number.isFinite(context) && context > 0) limits.contextWindow = context;
    if (Number.isFinite(output) && output > 0) limits.maxOutput = output;
    if (Object.keys(limits).length) (providers.minimax || (providers.minimax = {}))[id] = limits;
  }

  return { models, providers, prices };
}

// Snapshot every registered model with the capabilities the hand-written tables
// resolve on their own, so build() can tell which upstream values are a change.
//
// The previous catalog MUST be detached first. Leaving it installed makes each
// delta relative to the last one, so a value that still agrees with upstream
// looks like "no change" and is dropped — the file erases itself over two runs.
async function collectEntries() {
  const [{ default: registry }, { getCapabilitiesForModel, setCatalogSource }] = await Promise.all([
    import("open-sse/providers/registry/index.js"),
    import("open-sse/providers/capabilities.js"),
  ]);
  setCatalogSource(null);

  const entries = [];
  for (const provider of registry) {
    for (const model of provider.models || []) {
      entries.push({
        provider: provider.id,
        model: model.id,
        contextLength: model.contextLength,
        current: getCapabilitiesForModel(provider.id, model.id),
      });
    }
  }
  return entries;
}

// Run one sync. Returns a summary, or null when it could not complete.
export async function syncModelCatalog() {
  if (state.running) return null;
  state.running = true;
  try {
    const headers = { accept: "application/json" };
    // A file written by an older schema has to be rebuilt even when upstream is
    // unchanged, so only ask upstream for a 304 when the file is current.
    if (state.etag && state.fileVersion === CATALOG_VERSION) headers["if-none-match"] = state.etag;
    const response = await fetch(CATALOG_URL, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

    let result;
    if (response.status === 304) {
      result = { status: "unchanged" };
    } else if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    } else {
      // ~23ms to parse, once a day, on a server that is otherwise idle at this
      // point — not worth a worker thread.
      const catalog = await response.json();
      const etag = response.headers.get("etag") || null;
      const entries = await collectEntries();
      const { models, providers, prices } = build(catalog, entries);
      const serialized = JSON.stringify({ v: CATALOG_VERSION, etag, syncedAt: Date.now(), models, providers, prices });

      writeAtomic(CATALOG_FILE, serialized);
      writeAtomic(CATALOG_RAW_FILE, JSON.stringify(slim(catalog)));

      state.etag = etag;
      state.fileVersion = CATALOG_VERSION;
      invalidateCatalog();
      result = {
        status: "updated",
        etag,
        bytes: Buffer.byteLength(serialized),
        models: Object.keys(models).length,
        providers: Object.keys(providers).length,
      };
      console.log(`[modelCatalog] ${result.models} models, ${result.providers} providers, ${(result.bytes / 1024).toFixed(1)}KB`);
    }

    state.lastSync = Date.now();
    state.lastError = null;
    state.lastResult = result;
    return result;
  } catch (error) {
    state.lastError = error?.message || String(error);
    console.log(`[modelCatalog] sync failed: ${state.lastError}`);
    return null;
  } finally {
    // collectEntries() detaches the reader; put it back whatever happened.
    await installCatalogSource().catch(() => {});
    state.running = false;
  }
}

// The etag lives in the file we wrote, so a restart can resume from it instead
// of re-downloading 4.3MB to be told nothing changed.
function restoreEtag() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8"));
    state.etag = parsed.etag || null;
    state.fileVersion = parsed.v || 1;
    state.lastSync = fs.statSync(CATALOG_FILE).mtimeMs;
  } catch {
    state.etag = null;
    state.fileVersion = null;
  }
}

// Schedule the recurring sync. Disable entirely with MODEL_CATALOG_SYNC=off.
export function startModelCatalogSync() {
  if (timer) return;
  if (String(process.env.MODEL_CATALOG_SYNC || "").toLowerCase() === "off") return;
  restoreEtag();

  const schedule = (delay) => {
    timer = setTimeout(async () => {
      const result = await syncModelCatalog();
      schedule(result ? SYNC_INTERVAL_MS : RETRY_DELAY_MS);
    }, delay);
    timer.unref?.();
  };
  schedule(STARTUP_DELAY_MS);
}

// Discovery is shared by all active connections of the same provider.
const PROVIDER_SYNC_MS = 6 * 60 * 60 * 1000;
const MAX_CONCURRENT_SYNCS = 4;
const SYNC_SCAN_MS = 60 * 1000;

const pool = globalThis.__routerCatalogPool ??= {
  pending: new Map(),
  retryAfter: new Map(),
  lastFailed: new Map(),
  syncedAt: new Map(),
  queue: [],
  running: 0,
};

async function refreshProvider(provider) {
  const connections = await getProviderConnections({ provider, isActive: true });
  const candidates = connections.filter((conn) => conn.apiKey || conn.accessToken || provider === "ollama-local");
  const conn = selectCatalogAccount(candidates, pool.lastFailed.get(provider));
  if (!conn) return { models: [], unavailable: true, warning: "No available account for model sync." };
  const { discoverConnectionModels } = await import("./discovery.js");
  pool.lastFailed.set(provider, conn.id);
  const result = await discoverConnectionModels(conn);
  if (!result.models?.length || result.warning) return result;
  const entry = { provider, models: result.models, syncedAt: Date.now() };
  if (result.routable) entry.routable = result.routable;
  if (result.metadata) entry.metadata = result.metadata;
  try {
    if (!await saveProviderCatalog(conn, entry)) return { models: [], unavailable: true, warning: "Connection changed." };
  } catch (error) {
    console.warn("[modelCatalog] could not save models", error.name);
    return { models: entry.models, warning: "Could not save models.", unsaved: true };
  }
  return entry;
}

function runNextSync() {
  if (pool.running >= MAX_CONCURRENT_SYNCS || !pool.queue.length) return;
  pool.running++;
  const { provider, resolve, reject } = pool.queue.shift();
  refreshProvider(provider).then(resolve, reject).finally(() => {
    pool.running--;
    runNextSync();
  });
}

function dueForSync(provider, syncedAt) {
  return (pool.retryAfter.get(provider) || 0) <= Date.now() &&
    (!syncedAt || Date.now() - syncedAt >= PROVIDER_SYNC_MS);
}

async function syncProvider(provider, force) {
  const previous = (await readProviderCatalogs(new Set([provider]))).get(provider);
  if (previous?.metadata?.length && !pool.syncedAt.has(provider)) {
    const { restoreCodeBuddyCatalog } = await import("open-sse/services/codebuddyModels.js");
    restoreCodeBuddyCatalog(provider, previous.metadata);
  }
  if (previous) pool.syncedAt.set(provider, previous.syncedAt);
  if (!force && !dueForSync(provider, previous?.syncedAt)) {
    return previous || { models: [], warning: "Previous sync failed. Use Refresh to retry." };
  }
  const result = await new Promise((resolve, reject) => {
    pool.queue.push({ provider, resolve, reject });
    runNextSync();
  }).catch((error) => {
    console.warn("[modelCatalog] discovery failed", provider, error.name);
    return { warning: "Provider unavailable.", models: [] };
  });
  if (result.syncedAt) {
    pool.syncedAt.set(provider, result.syncedAt);
    pool.lastFailed.delete(provider);
    pool.retryAfter.delete(provider);
    return result;
  }
  pool.retryAfter.set(provider, Date.now() + (result.unavailable ? SYNC_SCAN_MS : RETRY_DELAY_MS));
  const warning = result.warning || result.error || "Provider returned no models.";
  if (previous && !result.unsaved) return { ...previous, warning: "Could not sync models. Showing the last saved list." };
  return { ...result, warning };
}

export function getProviderCatalog(provider, force = false) {
  if (pool.pending.has(provider)) return pool.pending.get(provider);
  const task = syncProvider(provider, force).catch((error) => {
    console.warn("[modelCatalog] could not load catalog", provider, error.name);
    pool.retryAfter.set(provider, Date.now() + RETRY_DELAY_MS);
    return { models: [], warning: "Could not load models." };
  }).finally(() => pool.pending.delete(provider));
  pool.pending.set(provider, task);
  return task;
}

async function scanProviders() {
  try {
    const providers = (await listCatalogProviders()).filter(supportsLiveCatalog);
    const active = new Set(providers.map(({ provider }) => provider));
    for (const map of [pool.syncedAt, pool.retryAfter, pool.lastFailed]) {
      for (const provider of map.keys()) {
        if (!active.has(provider)) map.delete(provider);
      }
    }
    for (const { provider, savedId } of providers) {
      if (dueForSync(provider, savedId && pool.syncedAt.get(provider))) void getProviderCatalog(provider);
    }
  } catch (error) {
    console.warn("[modelCatalog] provider scan failed", error.name);
  } finally {
    setTimeout(scanProviders, SYNC_SCAN_MS).unref?.();
  }
}

export function startProviderModelSync() {
  if (globalThis.__routerModelSync || ["phase-production-build", "phase-export", "phase-static"].includes(process.env.NEXT_PHASE)) return;
  globalThis.__routerModelSync = {
    forget(provider) {
      pool.syncedAt.delete(provider);
      pool.retryAfter.delete(provider);
      pool.lastFailed.delete(provider);
    },
    enqueue(conn) {
      if (!supportsLiveCatalog(conn) || !dueForSync(conn.provider, pool.syncedAt.get(conn.provider))) return;
      void getProviderCatalog(conn.provider);
    },
  };
  void scanProviders();
}
