// Pure data + normalization shared by the static capability table, the
// thinking-level picker and the live product-config reader.
//
// CodeBuddy's /v3/config payload is the authoritative catalog for both CN and
// intl (the gateway mirrors the same lineup). Each model entry carries
// maxInputTokens/maxOutputTokens/supportsImages/supportsReasoning plus
// reasoning.canDisableThinking/supportedEfforts; map those to 9router's caps
// instead of relying on provider-name globs.

import { CODEBUDDY_MODELS_SNAPSHOT } from "./codebuddyModelData.js";

export const CODEBUDDY_PROVIDER_IDS = ["codebuddy-cn", "codebuddy-intl"];

const PROVIDER_ALIASES = {
  cbcn: "codebuddy-cn",
  cbai: "codebuddy-intl",
};

// Legacy ids still accepted by the gateway that are not listed in the current
// product-config snapshot. Keep them mapped so existing custom/alias entries
// resolve to the model that actually serves them.
const LEGACY_ALIASES = {
  hy4: "hy4std",
  "hy4-flash": "hy4flash",
  "hy4-preview": "hy4-preview-x",
};

// The product-config payload still lists a few ids that the chat endpoint
// rejects with 11102 "model service info not found". Keep them out of the
// published model list (their capability metadata can remain as a fallback).
const UNAVAILABLE_MODEL_IDS = new Set(["glm-5.0", "glm-4.7", "hy4-preview-x"]);

// Previously published models that are absent from the current product-config
// snapshot. Keep them exposed so the catalog update does not silently remove
// ids users already selected. (hy4-preview stays in the CN list because it was
// already published; its replacement hy4-preview-x is in UNAVAILABLE.)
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
  "codebuddy-intl": [
    { id: "glm-5.2", name: "GLM-5.2" },
    { id: "glm-5.1", name: "GLM-5.1" },
    { id: "glm-5.0", name: "GLM-5.0" },
    { id: "glm-5.0-turbo", name: "GLM-5.0-Turbo" },
    { id: "glm-5v-turbo", name: "GLM-5v-Turbo" },
    { id: "glm-4.7", name: "GLM-4.7" },
    { id: "minimax-m3", name: "MiniMax-M3" },
    { id: "minimax-m2.7", name: "MiniMax-M2.7" },
    { id: "kimi-k2.7", name: "Kimi-K2.7-Code" },
    { id: "kimi-k2.6", name: "Kimi-K2.6" },
    { id: "kimi-k2.5", name: "Kimi-K2.5" },
    { id: "hy3-preview", name: "Hy3 Preview" },
    { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
    { id: "deepseek-v3-2-volc", name: "DeepSeek-V3.2" },
  ],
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

export function getCodeBuddyLegacyAliases() {
  return { ...LEGACY_ALIASES };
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

const STATIC_ENTRIES = new Map();
const ALIAS_TO_ID = new Map();

for (const raw of CODEBUDDY_MODELS_SNAPSHOT) {
  const entry = normalizeCodeBuddyModel(raw);
  if (!entry) continue;
  STATIC_ENTRIES.set(entry.id, entry);
  ALIAS_TO_ID.set(entry.id, entry.id);
  for (const alias of entry.aliases) ALIAS_TO_ID.set(alias, entry.id);
}
for (const [alias, id] of Object.entries(LEGACY_ALIASES)) {
  if (STATIC_ENTRIES.has(id)) ALIAS_TO_ID.set(alias, id);
}

// The provider map also carries the aliases so a request for a legacy id (or a
// product-config alias such as minimax-m2.7) gets the same limits/caps.
export const CODEBUDDY_STATIC_CAPABILITIES = {};
for (const [id, entry] of STATIC_ENTRIES) CODEBUDDY_STATIC_CAPABILITIES[id] = entry.caps;
for (const [alias, id] of ALIAS_TO_ID) {
  if (!CODEBUDDY_STATIC_CAPABILITIES[alias]) {
    CODEBUDDY_STATIC_CAPABILITIES[alias] = STATIC_ENTRIES.get(id).caps;
  }
}

export function getStaticCodeBuddyEntry(provider, model) {
  if (!normalizeCodeBuddyProvider(provider)) return null;
  const modelId = normalizeCodeBuddyModelId(model);
  const id = ALIAS_TO_ID.get(modelId) || modelId;
  return STATIC_ENTRIES.get(id) || null;
}

export function getStaticCodeBuddyCaps(provider, model) {
  return getStaticCodeBuddyEntry(provider, model)?.caps || null;
}

export function getStaticCodeBuddyThinkingLevels(provider, model) {
  return getStaticCodeBuddyEntry(provider, model)?.thinkingLevels || null;
}

export function getCodeBuddyLegacyPublishedModels(provider) {
  const providerId = normalizeCodeBuddyProvider(provider) || "codebuddy-cn";
  return LEGACY_PUBLISHED_MODELS[providerId] || [];
}

export function listCodeBuddyStaticModels(provider = "codebuddy-cn") {
  const providerId = normalizeCodeBuddyProvider(provider) || "codebuddy-cn";
  const models = [];
  const seen = new Set();
  for (const raw of CODEBUDDY_MODELS_SNAPSHOT) {
    if (!isCodeBuddyChatModel(raw)) continue;
    const entry = STATIC_ENTRIES.get(raw.id);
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
