// Pure data + normalization shared by the static capability table, the
// thinking-level picker and the live product-config reader.
//
// CodeBuddy's /v3/config payload is the authoritative catalog for each region.
// CN (copilot.tencent.com) and international (codebuddy.ai) publish different
// model lineups and per-model limits/efforts, so each provider keeps its own
// static snapshot, aliases and capability index. Each model entry carries
// maxInputTokens/maxOutputTokens/supportsImages/supportsReasoning plus
// reasoning.canDisableThinking/supportedEfforts.

import { CODEBUDDY_MODELS_SNAPSHOT } from "./codebuddyModelData.js";
import { CODEBUDDY_INTL_MODELS_SNAPSHOT } from "./codebuddyIntlModelData.js";

export const CODEBUDDY_PROVIDER_IDS = ["codebuddy-cn", "codebuddy-intl"];

const PROVIDER_ALIASES = {
  cbcn: "codebuddy-cn",
  cbai: "codebuddy-intl",
};

const SNAPSHOT_BY_PROVIDER = {
  "codebuddy-cn": CODEBUDDY_MODELS_SNAPSHOT,
  "codebuddy-intl": CODEBUDDY_INTL_MODELS_SNAPSHOT,
};

// Legacy ids still accepted by the CN gateway that are not listed in the
// current CN product-config snapshot. CN-only: intl publishes its own ids
// (e.g. hy4-preview directly, not mapped to hy4-preview-x).
const LEGACY_ALIASES_BY_PROVIDER = {
  "codebuddy-cn": {
    hy4: "hy4std",
    "hy4-flash": "hy4flash",
    "hy4-preview": "hy4-preview-x",
  },
  "codebuddy-intl": {},
};

// The product-config payload still lists a few ids that the CN chat endpoint
// rejects with 11102 "model service info not found". Keep them out of the
// published model list (their capability metadata can remain as a fallback).
const UNAVAILABLE_MODEL_IDS = new Set(["glm-5.0", "glm-4.7", "hy4-preview-x"]);

// Previously published CN models that are absent from the current CN product-config
// snapshot. Keep them exposed so the CN catalog update does not silently remove
// ids users already selected. intl's snapshot reflects intl's own live lineup
// without appending stale CN-era ids.
const LEGACY_PUBLISHED_MODELS = {
  "codebuddy-cn": [
    { id: "glm-5.2", name: "GLM-5.2" },
    { id: "glm-5.1", name: "GLM-5.1" },
    { id: "minimax-m3", name: "MiniMax-M3" },
    { id: "hy3", name: "Hy3" },
    { id: "hy4-preview", name: "Hy4-Preview" },
    { id: "glm-5.3", name: "GLM-5.3" },
    { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
    { id: "kimi-k3-1", name: "Kimi-K3" },
    { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview" },
    { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
  ],
  "codebuddy-intl": [],
};

// The gateway's published maxInputTokens is the ceiling, not always the default
// context length. kimi-k2.8-preview publishes supportedLengths
// [300000, 1000000] and defaults to 300000 unless the request opts in; the
// executor never does. Budgeting history for 1M would send more than the model
// actually accepts, so keep the effective default.
const EFFECTIVE_CONTEXT_OVERRIDES = {
  "kimi-k2.8-preview": 300000,
};

export function normalizeCodeBuddyProvider(provider) {
  if (typeof provider !== "string") return null;
  if (CODEBUDDY_PROVIDER_IDS.includes(provider)) return provider;
  return PROVIDER_ALIASES[provider] || null;
}

export function normalizeCodeBuddyModelId(model) {
  if (typeof model !== "string") return "";
  return model.split("/").pop().replace(/\([^()]+\)\s*$/, "").trim();
}

export function getCodeBuddyLegacyAliases(provider = "codebuddy-cn") {
  const providerId = normalizeCodeBuddyProvider(provider) || "codebuddy-cn";
  return { ...(LEGACY_ALIASES_BY_PROVIDER[providerId] || {}) };
}

export function normalizeCodeBuddyModel(raw) {
  if (!raw || typeof raw.id !== "string") return null;
  const reasoning = raw.reasoning && typeof raw.reasoning === "object" ? raw.reasoning : null;
  const reasoningEnabled = raw.supportsReasoning === true;
  let canDisableThinking = true;
  if (reasoningEnabled) {
    if (typeof reasoning?.canDisableThinking === "boolean") {
      canDisableThinking = reasoning.canDisableThinking;
    } else if (raw.onlyReasoning === true) canDisableThinking = false;
  }

  const caps = {
    tools: raw.supportsToolCall !== false,
    vision: raw.supportsImages === true,
    reasoning: reasoningEnabled,
    thinkingFormat: reasoningEnabled ? "openai" : null,
    thinkingCanDisable: canDisableThinking,
  };
  if (Number.isFinite(raw.maxInputTokens) && raw.maxInputTokens > 0) {
    caps.contextWindow = EFFECTIVE_CONTEXT_OVERRIDES[raw.id] || raw.maxInputTokens;
  }
  if (Number.isFinite(raw.maxOutputTokens) && raw.maxOutputTokens > 0) {
    caps.maxOutput = raw.maxOutputTokens;
  }

  const supportedEfforts = Array.isArray(reasoning?.supportedEfforts)
    ? reasoning.supportedEfforts.filter((effort) => typeof effort === "string" && effort.trim())
    : [];

  return {
    id: raw.id,
    name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((alias) => typeof alias === "string" && alias) : [],
    caps,
    thinkingLevels: reasoningEnabled && supportedEfforts.length ? supportedEfforts : null,
  };
}

function buildStaticIndex(providerId) {
  const entries = new Map();
  const aliasToId = new Map();
  for (const raw of SNAPSHOT_BY_PROVIDER[providerId] || []) {
    const entry = normalizeCodeBuddyModel(raw);
    if (!entry) continue;
    entries.set(entry.id, entry);
    aliasToId.set(entry.id, entry.id);
    for (const alias of entry.aliases) aliasToId.set(alias, entry.id);
  }
  for (const [alias, id] of Object.entries(LEGACY_ALIASES_BY_PROVIDER[providerId] || {})) {
    if (entries.has(id)) aliasToId.set(alias, id);
  }
  // Carry aliases so a request for a legacy id (or a product-config alias such
  // as minimax-m2.7) gets the same limits/caps.
  const capabilities = {};
  for (const [id, entry] of entries) capabilities[id] = entry.caps;
  for (const [alias, id] of aliasToId) {
    if (!capabilities[alias]) capabilities[alias] = entries.get(id).caps;
  }
  return { entries, aliasToId, capabilities };
}

const STATIC_INDEX_BY_PROVIDER = {
  "codebuddy-cn": buildStaticIndex("codebuddy-cn"),
  "codebuddy-intl": buildStaticIndex("codebuddy-intl"),
};

// Kept for callers that specifically want the CN static table.
export const CODEBUDDY_STATIC_CAPABILITIES = STATIC_INDEX_BY_PROVIDER["codebuddy-cn"].capabilities;
export const CODEBUDDY_INTL_STATIC_CAPABILITIES = STATIC_INDEX_BY_PROVIDER["codebuddy-intl"].capabilities;

export function getStaticCodeBuddyEntry(provider, model) {
  const providerId = normalizeCodeBuddyProvider(provider);
  if (!providerId) return null;
  const index = STATIC_INDEX_BY_PROVIDER[providerId];
  if (!index) return null;
  const modelId = normalizeCodeBuddyModelId(model);
  const id = index.aliasToId.get(modelId) || modelId;
  return index.entries.get(id) || null;
}

export function getStaticCodeBuddyCaps(provider, model) {
  return getStaticCodeBuddyEntry(provider, model)?.caps || null;
}

export function getStaticCodeBuddyThinkingLevels(provider, model) {
  return getStaticCodeBuddyEntry(provider, model)?.thinkingLevels || null;
}

export function getCodeBuddyLegacyPublishedModels(provider) {
  const providerId = normalizeCodeBuddyProvider(provider) || "codebuddy-cn";
  return (LEGACY_PUBLISHED_MODELS[providerId] || [])
    .filter((model) => !UNAVAILABLE_MODEL_IDS.has(model.id));
}

export function listCodeBuddyStaticModels(provider = "codebuddy-cn") {
  const providerId = normalizeCodeBuddyProvider(provider) || "codebuddy-cn";
  const models = [];
  const seen = new Set();
  const index = STATIC_INDEX_BY_PROVIDER[providerId];
  for (const raw of SNAPSHOT_BY_PROVIDER[providerId] || []) {
    if (!isCodeBuddyChatModel(raw)) continue;
    const entry = index?.entries.get(raw.id);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push({ id: entry.id, name: entry.name });
  }
  for (const legacy of getCodeBuddyLegacyPublishedModels(providerId)) {
    if (seen.has(legacy.id)) continue;
    seen.add(legacy.id);
    models.push({ id: legacy.id, name: legacy.name });
  }
  return models;
}

// Used by the live models resolver to test whether a product-config entry is a
// selectable chat model. Media-only entries publish tags and no token limits;
// unavailable ids are rejected upstream with 11102. Do not reject a chat model
// merely because it gains a feature tag such as "new".
export function isCodeBuddyChatModel(raw) {
  return Boolean(
    raw
    && typeof raw.id === "string"
    && raw.id !== "default"
    && !UNAVAILABLE_MODEL_IDS.has(raw.id)
    && raw.supportsToolCall === true
    && Number.isFinite(raw.maxInputTokens) && raw.maxInputTokens > 0
    && Number.isFinite(raw.maxOutputTokens) && raw.maxOutputTokens > 0
  );
}
