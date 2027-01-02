import snapshot from './public-catalog.v1.json';
const {providers, models, pricing} = snapshot;
export default providers;
export const PROVIDER_ID_TO_ALIAS = Object.fromEntries(providers.map(p=>[p.id,p.alias||p.id]));
export const PROVIDER_MODELS = models;
export const getProviderModels = id => {
  const list = models[PROVIDER_ID_TO_ALIAS[id] || id];
  return Array.isArray(list) ? list : [];
};
export const getModelsByProviderId = getProviderModels;
function lookup(id, model) {
  const list = getProviderModels(id);
  const base = typeof model === 'string' ? model.replace(/\([^()]+\)\s*$/, '').trim() : model;
  const found = list.find(entry => entry.id === model || entry.id === base)
    || (typeof base === 'string' && base ? list.find(entry => entry.id === `${id}/${base}`) : undefined);
  if (found || typeof base !== 'string' || (PROVIDER_ID_TO_ALIAS[id] || id) !== 'kr') return found;
  const normalized = base.replace(/(\d)-(\d)/g, '$1.$2');
  return normalized === base ? undefined : list.find(entry => entry.id === normalized);
}
export const getDefaultModel = id=>getProviderModels(id)[0]?.id ?? null;
export const findModelName = (id,model)=>lookup(id,model)?.name||model;
export const isValidModel = (id,model)=>!!lookup(id,model);
export const getModelQuotaFamily = (id,model)=>lookup(id,model)?.quotaFamily;
function metadataKey(provider, model) {
  if (!isCodeBuddy(provider)) return model;
  const list = getProviderModels(provider);
  const registered = key => list.some(entry => entry.id === key);
  if (registered(model)) return model;
  const trimmed = model.trim();
  const slash = trimmed.indexOf('/');
  const prefix = trimmed.slice(0, slash);
  const key = slash >= 0 && (prefix === provider || prefix === PROVIDER_ID_TO_ALIAS[provider])
    ? trimmed.slice(slash + 1).trim() : trimmed;
  return registered(key) ? key : key.replace(/\([^()]+\)$/, '').trimEnd();
}
function metadata(provider, key) {
  if (!isCodeBuddy(provider)) return lookup(provider, key);
  return getProviderModels(provider).find(entry => entry.id === key)
    ?? snapshot.codeBuddyLookup.find(row => row.id === key || row.aliases.includes(key));
}
const DEFAULT_CAPABILITIES = {
  vision: false,
  pdf: false,
  audioInput: false,
  videoInput: false,
  imageOutput: false,
  audioOutput: false,
  search: false,
  tools: true,
  reasoning: false,
  thinkingFormat: null,
  thinkingCanDisable: true,
  thinkingRange: null,
  thinkingEffortSupported: false,
  contextWindow: 200000,
  maxOutput: 64000,
};

function publicCaps({ format, ...rest }) {
  return format ? { ...rest, thinkingFormat: format } : rest;
}
const overrides = new Map();
for (const { provider = '', model, caps } of snapshot.capabilityOverrides) {
  if (!overrides.has(provider)) overrides.set(provider, new Map());
  overrides.get(provider).set(model, publicCaps(caps));
}
const capabilityAliases = new Map(snapshot.capabilityAliases.map(({ alias, provider }) => [alias, provider]));
const PATTERN_CAPABILITIES = snapshot.capabilityPatterns.map(({ pattern, caps }) => ({ pattern, caps: publicCaps(caps) }));

const SEP = "[-_/:.]";
const NOT_VISION = new RegExp(
  [
    `(^|${SEP})(image|img)(${SEP}|$)`,
    "stable-image", "gen[0-9]_image", "nanobanana", "imagine",
    "t2v", "i2v", "flux", "dall", "sdxl", "diffusion",
    "embed", "rerank", "guard", "moderation",
    "tts", "stt", "whisper", "voice", "speech", "audio",
  ].join("|"),
  "i"
);
const VISION_NAME = new RegExp(
  [
    `(^|${SEP})(vision|vl|vlm|multimodal|omni|visual)(${SEP}|$)`,
    `[0-9]\\.[0-9]+v(${SEP}|$)`,
    `(^|${SEP})glm-[0-9]+v(${SEP}|$)`,
    "(^|[-_/:.])(llava|pixtral|internvl|cogvlm|minicpm-v|moondream|idefics|fuyu)",
  ].join("|"),
  "i"
);
function looksLikeVisionModel(modelId) {
  if (!modelId) return false;
  const id = String(modelId).toLowerCase();
  if (NOT_VISION.test(id)) return false;
  return VISION_NAME.test(id);
}

const COMMANDCODE_TEXT_ONLY = new Set(snapshot.commandCodeTextOnly.map(id => id.split('/').pop().toLowerCase()));

const patternRegexCache = new Map();
function matchPattern(pattern, model) {
  let regex = patternRegexCache.get(pattern);
  if (!regex) {
    regex = new RegExp(
      "^" + pattern.split("*").map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
      "i"
    );
    patternRegexCache.set(pattern, regex);
  }
  return regex.test(model);
}

const own = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined;
const providerIds = new Map(providers.map(p => [p.alias || p.id, p.id]));

function inferredCaps(provider, model, base) {
  provider = capabilityAliases.get(provider) || provider;
  const scoped = provider && overrides.get(provider);
  const override = scoped && (scoped.get(model) || scoped.get(base) || scoped.get(`${provider}/${model}`));
  if (override) return override;
  if (provider === 'commandcode') {
    return {
      reasoning: true, thinkingFormat: 'commandcode', thinkingEffortSupported: true,
      vision: !COMMANDCODE_TEXT_ONLY.has(base.toLowerCase()), contextWindow: 1000000, maxOutput: 200000,
    };
  }
  const normalized = base.replace(/^glm-(\d+)-(\d+)(?=-|$)/i, 'glm-$1.$2');
  const models = overrides.get('');
  const exact = models?.get(base) || models?.get(model) || models?.get(normalized);
  const names = new Set([normalized, model, normalized.replace(/[\s_]+/g, '-')]);
  const caps = exact || PATTERN_CAPABILITIES.find(({ pattern }) => {
    for (const name of names) if (matchPattern(pattern, name)) return true;
    return false;
  })?.caps;
  return { ...caps, vision: caps?.vision || looksLikeVisionModel(model) };
}

export function getCapabilitiesForModel(id, model) {
  if (!model || typeof model !== 'string') return { ...DEFAULT_CAPABILITIES };
  const provider = providerIds.get(id) || id;
  return capabilitiesForKey(provider, metadataKey(provider, model));
}
function capabilitiesForKey(provider, model) {
  const buddy = isCodeBuddy(provider);
  const base = buddy ? model : model.slice(model.lastIndexOf('/') + 1);
  if (buddy) {
    const override = overrides.get(provider)?.get(model);
    if (override) return { ...DEFAULT_CAPABILITIES, ...override };
  }
  const entry = metadata(provider, model) || (base !== model && lookup(provider, base));
  const declared = entry?.caps ?? entry?.capabilities;
  const caps = declared && typeof declared === 'object' && !Array.isArray(declared) ? declared : undefined;
  if (caps && buddy) {
    // Legacy CodeBuddy ids absent from the static product-config fall back to
    // the shared family patterns, matching server capabilities.js.
    const pattern = PATTERN_CAPABILITIES.find(row =>
      matchPattern(row.pattern, model) || matchPattern(row.pattern, base));
    const format = pattern?.caps.thinkingFormat ?? 'openai';
    return { ...DEFAULT_CAPABILITIES, thinkingFormat: format, ...caps };
  }
  return { ...DEFAULT_CAPABILITIES, ...inferredCaps(provider, model, base), ...caps };
}
function supportsKiroEffort(model) {
  const normalized = model.toLowerCase().replace(/-/g, '.');
  if (/(?:^|[/.])gpt[/.]5[/.]6(?:[/.]|$)/.test(normalized)) return true;
  const version = normalized.match(/(?:^|[/.])claude(?:[/.][a-z]+)*[/.](\d+)(?:[/.](\d+))?(?:[/.]|$)/);
  if (!version) return false;
  const major = Number(version[1]);
  const minor = Number(version[2]);
  return major > 4 || (major === 4 && minor > 5 && minor < 1000);
}

function isCodeBuddy(provider) {
  return provider === 'codebuddy-cn' || provider === 'codebuddy-intl';
}
function inferThinkingLevels(rules, provider, model, format) {
  const hit = rules.patterns.find(row =>
    (!row.provider || row.provider === provider || (isCodeBuddy(provider) && isCodeBuddy(row.provider)))
    && matchPattern(row.pattern, model));
  if (hit) return hit.levels;
  const { compatible } = rules;
  if (typeof provider === 'string' && provider.startsWith(compatible.providerPrefix)) {
    const parts = model.replace(/\([^()]+\)\s*$/, '').toLowerCase().split('/');
    if (parts.some((part, index) => compatible.modelPrefixes.some(prefix =>
      (part === prefix && index === parts.length - 1) || part.startsWith(`${prefix}.`) || part.startsWith(`${prefix}-`)))) return compatible.levels;
  }
  return rules.formats.find(row => row.format === format)?.levels ?? rules.defaultLevels;
}

export function getThinkingLevels(id, model) {
  if (!model || typeof model !== 'string') return null;
  const provider = providerIds.get(id) || id || '';
  const key = metadataKey(provider, model);
  const declared = provider === 'codex' || isCodeBuddy(provider)
    ? metadata(provider, key)?.thinkingLevels : null;
  const rules = snapshot.thinkingRules;
  if (provider === 'kiro' && !supportsKiroEffort(model)) return null;
  const caps = capabilitiesForKey(provider, key);
  if (!caps.reasoning) return null;
  if (!rules) return declared ?? caps.thinkingLevels ?? null;
  const levels = declared ?? caps.thinkingLevels ?? inferThinkingLevels(rules, provider, key, caps.thinkingFormat);
  return caps.thinkingCanDisable === false ? levels.filter(level => level !== rules.disabledLevel) : levels;
}
export const getDefaultPricing = ()=>pricing;
export function getTtsVoicesForModel(id, model) {
  const byModel = snapshot.modelVoices[id];
  if (!byModel) return null;
  if (!Object.hasOwn(byModel, model)) return models[`${id}-tts-voices`] ?? null;
  return snapshot.voiceLists[byModel[model]] ?? [];
}
const MODEL_LOCK_PREFIX = 'modelLock_';
export function filterAvailableAccounts(connections, excludeId = null) {
  const now = Date.now();
  return connections.filter(connection => {
    if (excludeId && connection.id === excludeId) return false;
    return !(new Date(connection.rateLimitedUntil).getTime() > now);
  });
}

export function getEarliestModelLockUntil(connection) {
  if (!connection) return null;
  const now = Date.now();
  let earliest = Infinity;
  // Catalog selection considers both modelLock___all and individual model locks.
  for (const [key, value] of Object.entries(connection)) {
    if (!key.startsWith(MODEL_LOCK_PREFIX) || !value) continue;
    const until = new Date(value).getTime();
    if (until > now && until < earliest) earliest = until;
  }
  return Number.isFinite(earliest) ? new Date(earliest).toISOString() : null;
}
export const INPUT_TYPE_VALUES=['query','passage'];
export const DEFAULT_INPUT_TYPE='query';
export function aggregateComboCapabilities(comboModels, comboLookup = null, resolveCaps = null, _depth = 0) {
  if (!Array.isArray(comboModels) || !comboModels.length || _depth > 6) return null;
  const allCaps = comboModels.map((fullId) => {
    if (typeof fullId !== 'string' || !fullId) return { ...DEFAULT_CAPABILITIES };
    const slash = fullId.indexOf('/');
    const nested = slash < 0 && own(comboLookup, fullId);
    if (nested) {
      const combo = aggregateComboCapabilities(nested, comboLookup, resolveCaps, _depth + 1);
      if (combo) return combo;
    }
    const local = getCapabilitiesForModel(slash < 0 ? null : fullId.slice(0, slash), fullId.slice(slash + 1));
    const override = resolveCaps?.(fullId);
    if (!override) return local;
    const merged = { ...local, ...override };
    for (const key of ['contextWindow', 'maxOutput']) {
      if (!Number.isFinite(merged[key])) merged[key] = local[key];
    }
    return merged;
  });
  const first = allCaps[0];
  return {
    vision:      allCaps.some((c) => c.vision),
    pdf:         allCaps.some((c) => c.pdf),
    audioInput:  allCaps.some((c) => c.audioInput),
    videoInput:  allCaps.some((c) => c.videoInput),
    imageOutput: allCaps.some((c) => c.imageOutput),
    audioOutput: allCaps.some((c) => c.audioOutput),
    search:      allCaps.some((c) => c.search),
    tools:       allCaps.every((c) => c.tools),
    reasoning:          first.reasoning,
    thinkingFormat:     first.thinkingFormat,
    thinkingCanDisable: first.thinkingCanDisable,
    thinkingRange:      first.thinkingRange,
    contextWindow: Math.min(...allCaps.map((c) => c.contextWindow)),
    maxOutput:     Math.max(...allCaps.map((c) => c.maxOutput)),
  };
}
export function formatCost(cost) {
  if (cost === null || cost === undefined || isNaN(cost)) return "$0.00";
  return `$${cost.toFixed(2)}`;
}
export function parseAzureDeploymentNames(names) {
  return [...new Set(names.split(",").map((name) => name.trim()).filter(Boolean))];
}

export function getAzureDeploymentPool(data) {
  return data?.deploymentMode === "pool" && Array.isArray(data.enabledModels)
    ? data.enabledModels.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim())
    : [];
}
// Claude Code appends a bracketed context marker to the model name when the
// 1M-context beta is toggled on: `claude-opus-5` becomes `claude-opus-5[1m]`.
// The marker is a client-side annotation, not part of any model id: it never
// matches a combo name, an alias or a `provider/model` pair, so a request that
// carries it dies at model resolution with "Invalid model format".
//
// The capability itself travels in the `anthropic-beta: context-1m-2025-08-07`
// header, which is forwarded untouched — stripping the marker is enough to let
// the request route normally and still reach the upstream as a 1M request.

const CONTEXT_MARKER = /\[1m\]$/i;

// Returns { model, contextMarker } — contextMarker is null when there is none.
export function stripModelContextMarker(modelStr) {
  if (typeof modelStr !== "string") return { model: modelStr, contextMarker: null };
  const trimmed = modelStr.trim();
  const match = trimmed.match(CONTEXT_MARKER);
  if (!match) return { model: modelStr, contextMarker: null };
  return { model: trimmed.slice(0, -match[0].length), contextMarker: match[0].slice(1, -1).toLowerCase() };
}
export const GOOGLE_TTS_LANGUAGES = models['google-tts'];
