import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";

export const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";
const cache = globalThis[Symbol.for("9router.providerModelCatalog")] ??= new Map();
const PUBLIC_CATALOGS = new Map([
  ["opencode", "https://opencode.ai/zen/v1/models"],
  ["opencode-go", "https://opencode.ai/zen/go/v1/models"],
  ["openrouter", "https://openrouter.ai/api/v1/models"],
]);
const CAPABILITY_KEYS = ["vision", "pdf", "audioInput", "videoInput", "imageOutput", "audioOutput", "tools", "reasoning", "search", "thinkingCanDisable"];
const LEVELS = new Set(["none", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "thinking", "persistent"]);
const isTokenLimit = (value) => Number.isSafeInteger(value) && value > 0;
const isBoolean = (value) => typeof value === "boolean";
const includesModality = (values, kind) => values.some((value) =>
  typeof value === "string" && (value === kind || value.startsWith(`${kind}/`) || (kind === "pdf" && value === "application/pdf")));

export function isCompatibleCatalogProvider(provider) {
  return typeof provider === "string" &&
    (provider.startsWith("openai-compatible-") || provider.startsWith("anthropic-compatible-"));
}

export function readModelMetadata(row) {
  const capabilities = {};
  const declared = row.capabilities ?? {};
  const inputs = row.input_modalities ?? row.architecture?.input_modalities ?? row.modalities?.input;
  const outputs = row.output_modalities ?? row.architecture?.output_modalities ?? row.modalities?.output;
  if (Array.isArray(inputs) && inputs.length) {
    for (const [field, modality] of [["vision", "image"], ["pdf", "pdf"], ["audioInput", "audio"], ["videoInput", "video"]]) {
      capabilities[field] = includesModality(inputs, modality);
    }
  }
  if (Array.isArray(outputs) && outputs.length) {
    capabilities.imageOutput = includesModality(outputs, "image");
    capabilities.audioOutput = includesModality(outputs, "audio");
  }
  for (const key of CAPABILITY_KEYS) {
    const value = [row[key], declared[key], declared[key]?.supported].find(isBoolean);
    if (value !== undefined) capabilities[key] = value;
  }
  if (isBoolean(row.isVL) && capabilities.vision === undefined) capabilities.vision = row.isVL;
  if (isBoolean(row.tool_call) && capabilities.tools === undefined) capabilities.tools = row.tool_call;
  if (isBoolean(row.isReasoning) && capabilities.reasoning === undefined) capabilities.reasoning = row.isReasoning;
  if (Array.isArray(row.supported_parameters)) {
    capabilities.tools ??= row.supported_parameters.includes("tools");
    capabilities.reasoning ??= row.supported_parameters.some((key) => key === "reasoning" || key === "include_reasoning");
  }

  const wireEfforts = Array.isArray(row.reasoning_efforts);
  const advertised = row.reasoning_efforts ?? row.thinking_levels ?? declared.reasoning?.effort;
  const efforts = Array.isArray(advertised) ? advertised.filter((level) => LEVELS.has(level)) : undefined;
  const thinkingLevels = efforts && [...new Set(efforts.map((level) => level === "off" ? "none" : level))];
  if (thinkingLevels?.length) {
    capabilities.reasoning ??= true;
    capabilities.thinkingCanDisable ??= thinkingLevels.includes("none");
  } else if (wireEfforts) {
    capabilities.reasoning ??= false;
  }
  for (const [field, limits] of [
    ["contextWindow", [row.context_length, row.contextLength, row.limit?.context, declared.contextWindow]],
    ["maxOutput", [row.max_completion_tokens, row.max_output_tokens, row.maxOutputTokens, row.limit?.output, row.top_provider?.max_completion_tokens, declared.maxOutput]],
  ]) {
    const limit = limits.find(isTokenLimit);
    if (limit !== undefined) capabilities[field] = limit;
  }
  return {
    capabilities,
    thinkingLevels,
    wireEfforts: wireEfforts ? efforts : undefined,
    isChat: Array.isArray(outputs) && includesModality(outputs, "text"),
  };
}

function catalogUrl(provider, baseUrl) {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = `${provider.startsWith("anthropic-compatible-") ? path.replace(/\/messages$/, "") : path}/models`;
  return url.href;
}

function modelId(id, provider, prefix) {
  for (const scope of [prefix, provider]) {
    if (scope && id.startsWith(`${scope}/`)) return id.slice(scope.length + 1);
  }
  return id;
}

async function loadModels(provider, url, credentials, proxyOptions) {
  try {
    const headers = { [INTERNAL_MODELS_FETCH_HEADER]: "1", Accept: "application/json" };
    if (provider === "opencode") headers["x-opencode-client"] = "desktop";
    if (credentials.apiKey) headers.Authorization = `Bearer ${credentials.apiKey}`;
    if (provider.startsWith("anthropic-compatible-")) {
      headers["x-api-key"] = credentials.apiKey;
      headers["anthropic-version"] = "2023-06-01";
    }
    const options = { headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000) };
    const usesProxy = proxyOptions?.connectionProxyEnabled || proxyOptions?.vercelRelayUrl || proxyOptions?.strictProxy;
    const response = usesProxy ? await proxyAwareFetch(url, options, proxyOptions) : await fetch(url, options);
    if (!response.ok) return new Map();
    const data = await response.json();
    const rows = Array.isArray(data) ? data : data?.data ?? data?.models ?? data?.results;
    const models = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = row?.id || row?.name || row?.model;
      if (typeof id !== "string" || !id.trim()) continue;
      const key = modelId(id.trim(), provider, credentials.providerSpecificData?.prefix);
      if (key && !models.has(key)) models.set(key, { name: row.name || key, ...readModelMetadata(row) });
    }
    return models;
  } catch {
    return new Map();
  }
}

export function hasLiveModelCatalog(provider) {
  return PUBLIC_CATALOGS.has(provider) || isCompatibleCatalogProvider(provider);
}

export async function getLiveModelCatalog(provider, credentials, proxyOptions) {
  const publicUrl = PUBLIC_CATALOGS.get(provider);
  const baseUrl = credentials?.providerSpecificData?.baseUrl;
  if (!publicUrl && (!isCompatibleCatalogProvider(provider) || !credentials?.apiKey ||
    typeof baseUrl !== "string" || !baseUrl.trim())) return new Map();

  let url;
  try {
    url = publicUrl || catalogUrl(provider, baseUrl);
  } catch {
    return new Map();
  }
  // The public listings never receive a routing account's token.
  const auth = publicUrl ? {} : credentials;
  const key = publicUrl ? provider : auth.connectionId || auth.id;
  if (!key) return loadModels(provider, url, auth, proxyOptions);
  const fingerprint = JSON.stringify([provider, url, auth.providerSpecificData?.prefix,
    proxyOptions?.connectionProxyUrl || "", proxyOptions?.connectionNoProxy || "",
    proxyOptions?.vercelRelayUrl || "", !!proxyOptions?.strictProxy, !!proxyOptions?.connectionProxyEnabled]);
  const found = cache.get(key);
  if (found?.fingerprint === fingerprint && found.apiKey === auth.apiKey && found.expiresAt > Date.now()) {
    return found.models;
  }
  if (cache.size >= 128 && !cache.has(key)) cache.delete(cache.keys().next().value);
  const entry = { fingerprint, apiKey: auth.apiKey, expiresAt: Infinity };
  entry.models = loadModels(provider, url, auth, proxyOptions).then((models) => {
    entry.expiresAt = Date.now() + (models.size ? 60_000 : 5_000);
    return models;
  });
  cache.set(key, entry);
  return entry.models;
}

export function getCatalogModel(catalog, id) {
  return typeof id === "string" ? catalog?.get(id.replace(/\([^()]+\)\s*$/, "").trim()) : undefined;
}

export function resolveCatalogCapabilities(provider, model, routeProvider, metadata) {
  return { ...getCapabilitiesForModel(provider, model, routeProvider), ...metadata?.capabilities };
}

export function resolveCatalogThinkingLevels(provider, model, caps, metadata) {
  if (!caps.reasoning) return null;
  return metadata?.thinkingLevels ?? getThinkingLevels(provider, model);
}
