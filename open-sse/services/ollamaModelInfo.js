// OLLAMA SERVER (role 2 of the map at the top of open-sse/services/ollamaServer.js; not
// Ollama Cloud and not the ollama-local provider): model
// details for POST /api/show and the details block of /api/tags, built from the
// entries of 9router's own /v1/models list. Only what
// the gateway really knows is filled in: the context window and the capabilities.
// Fields Ollama defines but a gateway cannot know (size, digest, quantization) are
// empty strings, which is what Ollama itself returns for an unknown value.

import { REASONING_EFFORTS } from "./ollamaServer.js";

// The CLI requires distinct values and a default that belongs to the list.
// Unknown controls stay absent. An explicit provider default wins over the
// gateway's fallback for the bare /set think command.
function thinkingOf(entry) {
  const caps = entry.capabilities || {};
  if (caps.reasoning !== true || entry.kind === "embedding") return;
  const raw = entry.reasoning_efforts ?? entry.thinking_levels ?? caps.thinkingLevels;
  if (raw != null && !Array.isArray(raw)) return;
  const levels = (raw || []).map(v => typeof v === "object" ? v?.value : v);
  const allowOff = caps.thinkingCanDisable ?? (levels.includes("none") || levels.includes(false));
  const names = [...new Set(levels.filter(v => v !== "none" && REASONING_EFFORTS.has(v)))];
  // An explicit off-only list must not invent an enable switch.
  const toggle = levels.includes(true) || (!levels.length && allowOff);
  if (!names.length && !toggle && !allowOff) return;
  const values = [...(allowOff ? [false] : []), ...names];
  if (!names.length && toggle) values.push(true);
  const preferred = raw?.find(v => v?.default === true)?.value ?? caps.defaultEffort;
  const choice = preferred === "none" ? false : preferred;
  return { values, default: values.includes(choice) ? choice
    : names.includes("medium") ? "medium" : names[0] ?? values.at(-1) };
}

const DEFAULT_FAMILY = "9router";
const LATEST_TAG_SUFFIX = ":latest";

// Provider prefix of a "provider/model" id; combos and bare ids have none.
export function familyOfModelId(id) {
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : DEFAULT_FAMILY;
}

export function toOllamaDetails(entry) {
  const family = familyOfModelId(entry.id);
  return {
    parent_model: "",
    format: "",
    family,
    families: [family],
    parameter_size: "",
    quantization_level: "",
  };
}

/** Ollama's Go client decodes modified_at as a time: an empty string fails, so an unknown time is the epoch (as in /api/tags). */
const UNKNOWN_MODIFIED_AT = new Date(0).toISOString();
const EMBEDDING_KIND = "embedding";

function toIsoOrEpoch(createdSeconds) {
  if (!Number.isFinite(createdSeconds)) return UNKNOWN_MODIFIED_AT;
  const date = new Date(createdSeconds * 1000);
  return Number.isNaN(date.getTime()) ? UNKNOWN_MODIFIED_AT : date.toISOString();
}

function contextLengthOf(entry) {
  const candidates = [entry.context_length, entry.capabilities?.contextWindow, entry.max_context_length];
  return candidates.find((value) => Number.isFinite(value) && value > 0);
}

// Ollama capability names: completion, tools, vision, thinking; an embedding model
// has only "embedding" (Open WebUI picks embedding models by it).
function capabilityNamesOf(entry) {
  if (entry.kind === EMBEDDING_KIND) return [EMBEDDING_KIND];
  const capabilities = entry.capabilities || {};
  const names = ["completion"];
  if (capabilities.tools === true) names.push("tools");
  if (capabilities.vision === true) names.push("vision");
  if (capabilities.reasoning === true) names.push("thinking");
  return names;
}

// Find the list entry a client asked for. Ollama clients append ":latest" to a bare
// name, so an exact id wins and the stripped name is the fallback.
export function findModelEntry(models, requestedName) {
  if (typeof requestedName !== "string" || !requestedName) return null;
  const list = Array.isArray(models) ? models.filter((model) => typeof model?.id === "string") : [];
  const exact = list.find((model) => model.id === requestedName);
  if (exact) return exact;
  if (!requestedName.endsWith(LATEST_TAG_SUFFIX)) return null;
  const bareName = requestedName.slice(0, -LATEST_TAG_SUFFIX.length);
  return list.find((model) => model.id === bareName) || null;
}

// Ollama /api/show: context length is read by clients from model_info under
// "<architecture>.context_length".
// The other fields follow Ollama's OpenAPI ShowResponse. A gateway cannot know
// renderer, parser, template_source or licenses, so they are empty, never invented.
export function toOllamaShow(entry) {
  const details = toOllamaDetails(entry);
  const thinking = thinkingOf(entry);
  const modelInfo = { "general.architecture": details.family };
  const contextLength = contextLengthOf(entry);
  if (contextLength !== undefined) modelInfo[`${details.family}.context_length`] = contextLength;
  return {
    modelfile: "",
    parameters: "",
    template: "",
    renderer: "",
    parser: "",
    template_source: "none",
    license: "",
    licenses: [],
    modified_at: toIsoOrEpoch(entry.created),
    details,
    model_info: modelInfo,
    capabilities: capabilityNamesOf(entry),
    ...(thinking && { thinking }),
  };
}
