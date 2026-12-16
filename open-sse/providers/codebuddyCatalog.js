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

export function listCodeBuddyStaticModels() {
  return Array.from(STATIC_ENTRIES.values(), ({ id, name }) => ({ id, name }));
}

// Used by the live models resolver to test whether a product-config entry is a
// chat model (image/video models publish tags and no token limits).
export function isCodeBuddyChatModel(raw) {
  return Boolean(
    raw
    && typeof raw.id === "string"
    && raw.id !== "default"
    && raw.supportsToolCall === true
    && !(Array.isArray(raw.tags) && raw.tags.length > 0)
  );
}
