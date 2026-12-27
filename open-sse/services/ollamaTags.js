import { toOllamaDetails } from "./ollamaModelInfo.js";

// Ollama-compatible model list (GET /api/tags) built from 9router's own model
// list, so an Ollama client sees every model, combo and custom model the
// gateway routes. Only fields 9router really knows are emitted: Ollama also
// defines size, digest and details, but there is no honest value for them.

const OLLAMA_UNKNOWN_TIME = new Date(0).toISOString();

function toModifiedAt(createdSeconds) {
  if (!Number.isFinite(createdSeconds)) return OLLAMA_UNKNOWN_TIME;
  const modified = new Date(createdSeconds * 1000);
  // A finite but out-of-range value must not fail the whole listing.
  return Number.isNaN(modified.getTime()) ? OLLAMA_UNKNOWN_TIME : modified.toISOString();
}

// models: entries of the /v1/models list ({ id, created? }). created is epoch
// seconds; buildModelsList emits none today, so modified_at is the epoch for
// real data until a producer adds it. Entries without a
// string id are skipped; duplicate ids are listed once. Each entry also carries
// the details block (family; the other fields are empty), see ollamaModelInfo.js.
export function toOllamaTags(models) {
  const seen = new Set();
  const entries = [];
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model?.id !== "string" || !model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    entries.push({
      name: model.id,
      model: model.id,
      modified_at: toModifiedAt(model.created),
      details: toOllamaDetails(model),
    });
  }
  return { models: entries };
}
