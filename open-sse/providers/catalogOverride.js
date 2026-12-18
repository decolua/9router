// Read side of the model catalog synced from models.dev.
//
// The file is the source of truth; the only thing held in memory is a parsed
// copy dropped as soon as the file's mtime changes. getCapabilitiesForModel is
// synchronous and runs per request, so the hot path is one stat (~1us) and the
// parse (~0.1ms on a ~18KB file) only reruns after a sync.

import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";

export const CATALOG_FILE = path.join(DATA_DIR, "model-catalog.json");
// Trimmed upstream catalog, read by the add-models skill (not by the router).
export const CATALOG_RAW_FILE = path.join(DATA_DIR, "model-catalog-raw.json");

// Older versions are rebuilt even when the upstream ETag is unchanged; v3 also
// carries the per-provider list prices read by pricingRepo. v4 includes the
// models.dev decision-type rows fetched with ?type=all.
export const CATALOG_VERSION = 4;

const EMPTY = { models: {}, providers: {}, prices: {} };
let cache = EMPTY;
let cachedMtime = -1;

// "zai-org/GLM-4.6V:free" -> "glm-4.6v"
function baseId(model) {
  if (!model) return "";
  const withoutVendor = model.includes("/") ? model.split("/").pop() : model;
  return withoutVendor.toLowerCase().split(":")[0];
}

function load() {
  let mtime;
  try {
    mtime = fs.statSync(CATALOG_FILE).mtimeMs;
  } catch {
    cache = EMPTY;
    cachedMtime = -1;
    return cache;
  }
  if (mtime === cachedMtime) return cache;

  cachedMtime = mtime;
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8"));
    cache = { models: parsed?.models || {}, providers: parsed?.providers || {}, prices: parsed?.prices || {} };
  } catch {
    cache = EMPTY;
  }
  return cache;
}

// Modalities are recorded per gateway upstream, and gateways disagree about the
// same weights — some do not proxy images at all — so the key is provider +
// model, in the local provider id space, exactly like the limits below. Keying
// by model id alone made short ids collide across vendors: "auto", "free" and
// "efficient" are router modes in one catalog and model names in another, and a
// request to the router mode inherited a stranger's vision.
export function getCatalogModalities(provider, model) {
  if (!provider) return null;
  return load().models[`${provider}:${baseId(model)}`] || null;
}

// Context and output limits are a property of the gateway too: each one
// truncates differently, so these stay keyed by provider + model.
export function getCatalogLimits(provider, model) {
  const byProvider = provider && load().providers[provider];
  if (!byProvider) return null;
  return byProvider[model] || byProvider[baseId(model)] || null;
}

// List price published upstream for this provider + model, in the same shape as
// MODEL_PRICING. Server only (pricingRepo); null when the catalog has none.
export function getCatalogPricing(provider, model) {
  if (!provider || !model) return null;
  return load().prices[`${provider}:${baseId(model)}`] || null;
}

// Provider-specific catalog fallbacks run before the vendor-family fallback.
// Multiplexer gateways (e.g. CodeBuddy CN) resell models from several vendors
// and have no single models.dev row; their closest official list-price source
// can still be named explicitly. Aliases are exact-id rewrites only and apply
// to this provider's fallback lookup, never to other providers.
export const PROVIDER_CATALOG_FALLBACKS = {
  "codebuddy-cn": {
    providers: ["tencent-tokenhub"],
    aliases: {
      // CodeBuddy calls Kimi-K3 "kimi-k3-1"; models.dev/Tencent list it as kimi-k3.
      "kimi-k3-1": "kimi-k3",
      // CodeBuddy's hy4-preview is priced the same as Tencent's hy4 in models.dev.
      "hy4-preview": "hy4",
    },
  },
};

export function getProviderFallbackCatalogPricing(provider, model) {
  if (!provider || !model) return null;
  const fallback = PROVIDER_CATALOG_FALLBACKS[provider];
  if (!fallback) return null;
  const id = baseId(String(model).trim().replace(/\s+/g, "-"));
  if (!id) return null;
  const ids = [id];
  const alias = fallback.aliases?.[id];
  if (alias && alias !== id) ids.push(alias);
  for (const candidate of ids) {
    for (const fallbackProvider of fallback.providers || []) {
      const hit = getCatalogPricing(fallbackProvider, candidate);
      if (hit) return hit;
    }
  }
  return null;
}

// Multiplexer gateways (CodeBuddy, QwenWork, Qoder, custom nodes) resell models
// from several vendors and have no single models.dev provider row. When their
// own provider-specific lookup misses, fall back to the vendor's exact list price
// before the stale wildcard table. Only exact ids are matched here.
const FAMILY_PRICING_PROVIDERS = [
  [/^glm-/, ["zai", "zhipuai", "alibaba-cn"]],
  [/^kimi-/, ["kimi", "moonshotai", "alibaba-cn"]],
  [/^deepseek-/, ["deepseek", "alibaba-cn"]],
  [/^qwen/, ["alibaba-cn", "alibaba"]],
  [/^minimax-/, ["minimax", "minimax-cn"]],
  [/^step-/, ["stepfun", "stepfun-ai"]],
  [/^mimo-/, ["xiaomi"]],
  [/^claude-/, ["anthropic"]],
  [/^gpt-/, ["openai"]],
  [/^gemini-/, ["google"]],
  [/^grok-/, ["xai"]],
];

export function getCanonicalCatalogPricing(model) {
  if (!model) return null;
  const id = baseId(String(model).trim().replace(/\s+/g, "-"));
  if (!id) return null;
  const prices = load().prices;
  for (const [pattern, providers] of FAMILY_PRICING_PROVIDERS) {
    if (!pattern.test(id)) continue;
    for (const provider of providers) {
      const hit = prices[`${provider}:${id}`];
      if (hit) return hit;
    }
    return null;
  }
  return null;
}

// Force a re-read on the next lookup (called right after a sync writes the file).
export function invalidateCatalog() {
  cachedMtime = -1;
}

// Hand the reader to capabilities.js. That module is bundled into the browser
// too, so it cannot import this file directly — the server pushes it in.
export async function installCatalogSource() {
  const { setCatalogSource } = await import("./capabilities.js");
  setCatalogSource({ getModalities: getCatalogModalities, getLimits: getCatalogLimits });
}
