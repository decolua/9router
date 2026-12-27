/**
 * OLLAMA SERVER (role 2 of the map at the top of open-sse/services/ollamaServer.js):
 * the model list an Ollama client sees, for /api/tags, /api/show and model-name
 * resolution in /api/chat, /api/generate and /api/embed.
 *
 * It is the /v1/models list (chat models, combos, custom models) plus the embedding
 * models /api/embed serves, filtered by what the calling key may use. Embedding
 * entries are marked kind "embedding" so /api/show reports the embedding capability.
 *
 * Failure boundary: a key that is expired or over its limit gets its denial response
 * back and no catalog is built.
 */

import { advertisedModels, discoverCombosOnly } from "@/sse/services/modelDiscovery.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { findModelEntry } from "open-sse/services/ollamaModelInfo.js";

const CHAT_MODEL_KINDS = ["llm"];
const EMBEDDING_MODEL_KINDS = ["embedding"];
const EMBEDDING_KIND = "embedding";
const LATEST_TAG_SUFFIX = ":latest";

/**
 * The models the calling key may use, as /v1/models entries.
 * @param {Request} request the client request (carries the API key)
 * @returns {Promise<{denied: Response}|{models: object[]}>} the denial, or the list
 */
export async function listModelsForOllamaClient(request, { discovery = false } = {}) {
  const accessContext = await getKeyAccessContext(request, { discovery });
  if (accessContext?.denied) return { denied: accessContext.denied };
  // Limit advertisements only. Explicit provider and embedding lookups still work.
  const combosOnly = discovery && await discoverCombosOnly(accessContext);
  if (combosOnly) {
    const chat = await buildModelsList(CHAT_MODEL_KINDS, { skipDynamicFetch: true });
    const combos = advertisedModels(chat, combosOnly);
    return { models: await filterModelsListForKey(accessContext, combos) };
  }
  const [chatModels, embeddingModels] = await Promise.all([
    buildModelsList(CHAT_MODEL_KINDS),
    buildModelsList(EMBEDDING_MODEL_KINDS),
  ]);
  const chatIds = new Set(chatModels.map((model) => model?.id));
  const embeddingOnly = embeddingModels
    .filter((model) => !chatIds.has(model?.id))
    .map((model) => ({ ...model, kind: EMBEDDING_KIND }));
  return { models: await filterModelsListForKey(accessContext, [...chatModels, ...embeddingOnly]) };
}

/**
 * The gateway model id for a name an Ollama client sends. Ollama clients append
 * ":latest" to a bare name (team-combo becomes team-combo:latest); such a name is
 * looked up in the list, exact id first, and every other name passes through
 * unchanged so routing stays the same as /v1.
 * @param {Request} request the client request
 * @param {string} requestedName model name from the Ollama request
 * @returns {Promise<{denied: Response}|{model: string}>} the denial, or the id to route
 */
export async function resolveOllamaModelName(request, requestedName) {
  if (!requestedName.endsWith(LATEST_TAG_SUFFIX)) return { model: requestedName };
  const listed = await listModelsForOllamaClient(request);
  if (listed.denied) return listed;
  return { model: findModelEntry(listed.models, requestedName)?.id ?? requestedName };
}
