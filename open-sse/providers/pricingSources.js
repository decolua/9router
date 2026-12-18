// Provider-specific pricing source policy: maps a gateway/model to the
// models.dev catalog rows that price it. This is price-only — it never changes
// provider capabilities, modalities, or limits.
//
// Built-in defaults live here so all pricing-source resolution (built-in
// provider fallbacks, custom node pricingProvider, URL inference, canonical
// vendor families) goes through one lookup path.

import { catalogModelId, getCatalogPricing } from "./catalogOverride.js";
import { getPricingModelId } from "./pricing.js";

export const PROVIDER_PRICING_SOURCES = {
  // Codex uses OpenAI list prices for usage estimates; keep it in pricing so
  // OpenAI's capabilities and limits stay scoped to OpenAI.
  codex: {
    providers: ["openai"],
  },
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

// Best-effort hostname defaults for custom compatible nodes. An explicit
// pricingProvider on a node always wins over this inference.
const BASE_URL_PRICING_PROVIDERS = [
  { host: "dashscope-intl.aliyuncs.com", provider: "alibaba" },
  { host: "dashscope.aliyuncs.com", provider: "alibaba-cn" },
  { suffix: ".maas.aliyuncs.com", provider: "alibaba-cn" },
  { host: "copilot.tencent.com", provider: "codebuddy-cn" },
  { host: "api.openai.com", provider: "openai" },
  { host: "api.anthropic.com", provider: "anthropic" },
  { host: "openrouter.ai", provider: "openrouter" },
];

export function inferPricingProviderFromBaseUrl(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  let host;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const rule of BASE_URL_PRICING_PROVIDERS) {
    if (rule.host ? host === rule.host : host.endsWith(rule.suffix)) return rule.provider;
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

function getProviderFallbackCatalogPricing(provider, model) {
  if (!provider || !model) return null;
  const source = PROVIDER_PRICING_SOURCES[provider];
  if (!source) return null;
  const id = catalogModelId(String(model).trim().replace(/\s+/g, "-"));
  if (!id) return null;
  const ids = [id];
  const alias = source.aliases?.[id];
  if (alias && alias !== id) ids.push(alias);
  for (const candidate of ids) {
    for (const fallbackProvider of source.providers || []) {
      const hit = getCatalogPricing(fallbackProvider, candidate);
      if (hit) return hit;
    }
  }
  return null;
}

export function getCanonicalCatalogPricing(model) {
  if (!model) return null;
  const id = catalogModelId(String(model).trim().replace(/\s+/g, "-"));
  if (!id) return null;
  for (const [pattern, providers] of FAMILY_PRICING_PROVIDERS) {
    if (!pattern.test(id)) continue;
    for (const provider of providers) {
      const hit = getCatalogPricing(provider, id);
      if (hit) return hit;
    }
    return null;
  }
  return null;
}

// Unified synced-catalog lookup:
//   1. provider's own catalog row
//   2. custom-compatible node's mapped pricingProvider row
//   3. built-in provider-specific pricing sources/aliases (provider, then mapped)
//   4. canonical vendor-family catalog row
export function resolveCatalogPricing(provider, model, pricingProvider = null) {
  if (!model) return null;
  const lookupModel = getPricingModelId(provider, model);

  const direct = getCatalogPricing(provider, lookupModel);
  if (direct) return direct;

  if (pricingProvider && pricingProvider !== provider) {
    const mapped = getCatalogPricing(pricingProvider, lookupModel);
    if (mapped) return mapped;
  }

  for (const sourceProvider of [provider, pricingProvider]) {
    if (!sourceProvider) continue;
    const fallback = getProviderFallbackCatalogPricing(sourceProvider, lookupModel);
    if (fallback) return fallback;
  }

  return getCanonicalCatalogPricing(lookupModel);
}
