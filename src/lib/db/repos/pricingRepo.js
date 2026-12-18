import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";

const pricingKv = makeKv("pricing");
const CACHE_TTL_MS = 5000;

let cache = { value: null, expiresAt: 0 };

function invalidate() {
  cache = { value: null, expiresAt: 0 };
}

async function getUserPricing() {
  return await pricingKv.getAll();
}

// Infer a models.dev/catalog provider for custom OpenAI-compatible nodes when
// the node has no explicit pricingProvider. Keep this narrow: only hosts whose
// list-price namespace we know.
export function inferPricingProviderFromBaseUrl(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  let host;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === "dashscope-intl.aliyuncs.com") return "alibaba";
  if (host === "dashscope.aliyuncs.com" || host.endsWith(".maas.aliyuncs.com")) return "alibaba-cn";
  if (host === "copilot.tencent.com") return "codebuddy-cn";
  if (host === "api.openai.com") return "openai";
  if (host === "api.anthropic.com") return "anthropic";
  if (host === "openrouter.ai") return "openrouter";
  return null;
}

let registryInfoPromise = null;

async function getProviderRegistryInfo() {
  if (!registryInfoPromise) {
    registryInfoPromise = import("open-sse/providers/registry/index.js")
      .then(({ default: registry }) => {
        const aliasesByProvider = new Map();
        const modelUpstream = new Map();
        for (const entry of registry || []) {
          const aliases = [...new Set([entry.id, entry.alias, entry.uiAlias, ...(entry.aliases || [])].filter(Boolean))];
          if (!aliases.length) continue;
          const aliasSet = new Set(aliases);
          for (const alias of aliases) {
            aliasesByProvider.set(alias, aliasSet);
            for (const model of entry.models || []) {
              if (!model?.id || !model.upstreamModelId || model.upstreamModelId === model.id) continue;
              modelUpstream.set(`${alias}|${model.id}`, model.upstreamModelId);
            }
          }
        }
        return { aliasesByProvider, modelUpstream };
      })
      .catch(() => ({ aliasesByProvider: new Map(), modelUpstream: new Map() }));
  }
  return await registryInfoPromise;
}

function lookupRegistryUpstream(info, providerAliases, model) {
  for (const alias of providerAliases) {
    const hit = info.modelUpstream.get(`${alias}|${model}`);
    if (hit) return hit;
  }
  return null;
}

async function resolveProviderNodePricingProvider(provider) {
  if (typeof provider !== "string" || !/^(?:openai-compatible|anthropic-compatible)-/.test(provider)) return null;
  try {
    const { getProviderNodeById } = await import("./nodesRepo.js");
    const node = await getProviderNodeById(provider);
    if (!node) return null;
    if (typeof node.pricingProvider === "string" && node.pricingProvider.trim()) {
      return node.pricingProvider.trim();
    }
    return inferPricingProviderFromBaseUrl(node.baseUrl);
  } catch {
    return null;
  }
}

export async function getPricing() {
  const now = Date.now();
  if (cache.value && cache.expiresAt > now) return cache.value;

  const userPricing = await getUserPricing();
  const { PROVIDER_PRICING } = await import("open-sse/providers/pricing.js");
  const merged = {};

  for (const [provider, models] of Object.entries(PROVIDER_PRICING)) {
    merged[provider] = { ...models };
    if (userPricing[provider]) {
      for (const [model, pricing] of Object.entries(userPricing[provider])) {
        merged[provider][model] = merged[provider][model]
          ? { ...merged[provider][model], ...pricing }
          : pricing;
      }
    }
  }

  for (const [provider, models] of Object.entries(userPricing)) {
    if (!merged[provider]) {
      merged[provider] = { ...models };
    } else {
      for (const [model, pricing] of Object.entries(models)) {
        if (!merged[provider][model]) merged[provider][model] = pricing;
      }
    }
  }

  cache = { value: merged, expiresAt: now + CACHE_TTL_MS };
  return merged;
}

export async function getPricingForModel(provider, model) {
  if (!model) return null;
  const userPricing = await getUserPricing();
  // Exact raw user override is always authoritative.
  if (provider && userPricing[provider]?.[model]) return userPricing[provider][model];

  const {
    getPricingForModel: resolveConst,
    getExactPricingForModel: resolveExact,
    getPricingModelId,
    PROVIDER_PRICING,
    isFreeModel,
  } = await import("open-sse/providers/pricing.js");

  if (isFreeModel(model)) return resolveConst(provider, model);

  const candidates = [];
  const addCandidate = (value) => {
    if (typeof value !== "string") return false;
    const v = value.trim();
    if (!v || candidates.includes(v)) return false;
    candidates.push(v);
    return true;
  };

  // Prefer the unannotated id (strip [1m] and (xhigh)-style suffixes) then raw.
  addCandidate(getPricingModelId(provider, model));
  addCandidate(model);

  const userOverride = (candidate) => (provider && userPricing[provider]?.[candidate]) || null;
  // A user override on the base id applies to annotated variants; exact raw was checked above.
  for (const candidate of candidates) {
    const hit = userOverride(candidate);
    if (hit) return hit;
  }

  const { getCatalogPricing, getCanonicalCatalogPricing, getProviderFallbackCatalogPricing } = await import("open-sse/providers/catalogOverride.js");
  const pricingProvider = await resolveProviderNodePricingProvider(provider);

  const lookupSynced = (candidate) => {
    // 1. Provider-specific models.dev row (catalog handles codex -> openai price fallback).
    const direct = getCatalogPricing(provider, candidate);
    if (direct) return direct;
    // 2. Custom OpenAI/Anthropic-compatible node mapped to its upstream catalog provider.
    if (pricingProvider && pricingProvider !== provider) {
      const mapped = getCatalogPricing(pricingProvider, candidate);
      if (mapped) return mapped;
    }
    // 3. Built-in multiplexers mapped to a reseller catalog (e.g. codebuddy-cn -> tencent-tokenhub).
    for (const p of [provider, pricingProvider]) {
      if (!p) continue;
      const providerFallback = getProviderFallbackCatalogPricing(p, candidate);
      if (providerFallback) return providerFallback;
    }
    // 4. Multiplexer gateways with no own provider row: exact vendor list price.
    return getCanonicalCatalogPricing(candidate);
  };

  // Provider-specific hand-written overrides and synced catalog prices beat static/pattern tables.
  for (const candidate of candidates) {
    if (provider && PROVIDER_PRICING[provider]?.[candidate]) return PROVIDER_PRICING[provider][candidate];
    const synced = lookupSynced(candidate);
    if (synced) return synced;
  }

  // Enrich candidates lazily only when direct lookup missed:
  //   - registry upstreamModelId (e.g. codex *-review -> base model)
  //   - customModels display name (e.g. Qoder gfmodel -> GLM-5.3-Flash)
  const registryInfo = await getProviderRegistryInfo();
  const providerAliases = registryInfo.aliasesByProvider.get(provider) || new Set([provider]);
  const enriched = [];
  const addEnriched = (value) => {
    if (typeof value !== "string") return;
    const v = value.trim();
    if (v && !candidates.includes(v) && !enriched.includes(v)) enriched.push(v);
  };

  for (const candidate of candidates) {
    const upstream = lookupRegistryUpstream(registryInfo, providerAliases, candidate);
    if (upstream) {
      addEnriched(getPricingModelId(provider, upstream));
      addEnriched(upstream);
    }
  }

  try {
    const { getCustomModels } = await import("./aliasRepo.js");
    const customModels = await getCustomModels();
    for (const custom of customModels || []) {
      if (!custom || typeof custom !== "object" || !providerAliases.has(custom.providerAlias)) continue;
      if (custom.id !== model && !candidates.includes(custom.id)) continue;
      if (custom.upstreamModelId) addEnriched(getPricingModelId(provider, custom.upstreamModelId));
      if (typeof custom.name === "string" && custom.name.trim()) {
        addEnriched(getPricingModelId(provider, custom.name.trim().replace(/\s+/g, "-")));
      }
    }
  } catch {
    // Custom-model lookup is best-effort; base pricing still works without the DB row.
  }

  for (const candidate of enriched) {
    candidates.push(candidate);
    const hitUser = userOverride(candidate);
    if (hitUser) return hitUser;
    if (provider && PROVIDER_PRICING[provider]?.[candidate]) return PROVIDER_PRICING[provider][candidate];
    const synced = lookupSynced(candidate);
    if (synced) return synced;
  }

  // Exact static rates across all candidates must beat any broad wildcard pattern.
  for (const candidate of candidates) {
    const exact = resolveExact(provider, candidate);
    if (exact) return exact;
  }

  // Finally the static pattern table.
  for (const candidate of candidates) {
    const resolved = resolveConst(provider, candidate);
    if (resolved) return resolved;
  }
  return null;
}

// Atomic merge inside transaction (per-provider read-modify-write)
export async function updatePricing(pricingData) {
  const db = await getAdapter();
  db.transaction(() => {
    for (const [provider, models] of Object.entries(pricingData)) {
      const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      const current = row ? (parseJson(row.value, {}) || {}) : {};
      const merged = { ...current };
      for (const [model, pricing] of Object.entries(models)) {
        merged[model] = pricing;
      }
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(merged)]
      );
    }
  });
  invalidate();
  return await getUserPricing();
}

export async function resetPricing(provider, model) {
  if (!provider) return await getUserPricing();
  const db = await getAdapter();
  db.transaction(() => {
    if (!model) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      return;
    }
    const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    const current = row ? (parseJson(row.value, {}) || {}) : {};
    delete current[model];
    if (Object.keys(current).length === 0) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    } else {
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(current)]
      );
    }
  });
  invalidate();
  return await getUserPricing();
}

export async function resetAllPricing() {
  await pricingKv.clear();
  invalidate();
  return {};
}
