/**
 * OLLAMA SERVER side: request handlers behind the root /api/chat, /api/generate,
 * /api/embed, /api/embeddings and the unsupported management routes.
 *
 * Role: 9router answers as an Ollama server for Ollama clients. A request in Ollama
 * format is converted (open-sse/services/ollamaServer.js), sent through the normal
 * gateway handlers (handleChat, handleEmbeddings: same keys, combos and fallback as
 * /v1), and the answer is converted back. This is not the Ollama Cloud provider and
 * not the ollama-local provider. The role map for all three is at the top of
 * open-sse/services/ollamaServer.js.
 *
 * Failure boundary: a bad request answers 400 in Ollama's {"error": "..."} shape; an
 * upstream failure keeps its status and message; an exception inside the gateway
 * answers 500 in the same shape; routes that need a model store (create, copy,
 * delete, pull, push, blobs) answer 501.
 */

import { handleChat } from "@/sse/handlers/chat.js";
import { handleEmbeddings } from "@/sse/handlers/embeddings.js";
import { initTranslators } from "open-sse/translator/index.js";
import { findModelEntry } from "open-sse/services/ollamaModelInfo.js";
import { listModelsForOllamaClient, resolveOllamaModelName } from "@/sse/services/ollamaModelCatalog.js";
import {
  OLLAMA_CORS_HEADERS,
  ollamaChatToOpenAi,
  ollamaEmbedToOpenAi,
  ollamaGenerateToOpenAi,
  openAiToOllamaChat,
  openAiToOllamaEmbed,
  openAiToOllamaEmbedding,
  openAiToOllamaGenerate,
  openAiStreamToOllama,
  ollamaError,
  toOllamaErrorResponse,
} from "open-sse/services/ollamaServer.js";

export { ollamaError, toOllamaErrorResponse };

/** keep_alive 0, "0" or a zero duration ("0s", "0m") means unload, as in Ollama. */
const ZERO_DURATION = /^0+(\.0+)?(ns|us|µs|ms|s|m|h)?$/;
const INTERNAL_ERROR_STATUS = 500;
const BODY_DESCRIBING_HEADER_NAMES = ["content-length", "content-encoding", "transfer-encoding"];
const NOT_FOUND_STATUS = 404;
let translatorsReady = false;

async function ensureTranslators() {
  if (translatorsReady) return;
  await initTranslators();
  translatorsReady = true;
}

/**
 * A management route's 501 for HEAD: same status and headers, no body (HEAD has none).
 * @param {string} operation route name for the message
 * @returns {Promise<Response>} 501 without a body
 */
export async function ollamaUnsupportedHead(operation) {
  const unsupported = ollamaUnsupported(operation);
  return new Response(null, { status: unsupported.status, headers: unsupported.headers });
}

export function ollamaPreflight() {
  return new Response(null, { headers: OLLAMA_CORS_HEADERS });
}

/** Management routes need a model store this gateway does not have. */
export function ollamaUnsupported(operation) {
  return ollamaError(
    `${operation} is not supported: this gateway routes requests to hosted models and does not store models`,
    501,
  );
}

async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

// Keep the caller's credentials and routing headers, replace the body.
function forwardAsJson(request, payload) {
  const headers = new Headers(request.headers);
  // The new body is plain JSON: drop the headers that described the original one.
  for (const name of BODY_DESCRIBING_HEADER_NAMES) headers.delete(name);
  headers.set("content-type", "application/json");
  return new Request(request.url, { method: "POST", signal: request.signal, headers, body: JSON.stringify(payload) });
}

/**
 * Ollama's answer to a load or unload request (empty messages or prompt). The
 * gateway holds no model, but like Ollama it answers 404 for a model the calling
 * key cannot see, and the key's denial for an expired or over-limit key.
 * @param {Request} request the client request
 * @param {object} body Ollama request
 * @param {object} emptyAnswer the endpoint's empty fields (message or response)
 * @returns {Promise<Response>} the load/unload answer, the denial or a 404
 */
async function answerLoadRequest(request, body, emptyAnswer) {
  const listed = await listModelsForOllamaClient(request);
  if (listed.denied) return toOllamaErrorResponse(listed.denied);
  if (!findModelEntry(listed.models, body.model)) {
    return ollamaError(`model '${body.model}' not found`, NOT_FOUND_STATUS);
  }
  return jsonResponse({
    model: body.model,
    created_at: new Date().toISOString(),
    ...emptyAnswer,
    done: true,
    done_reason: loadOrUnloadReason(body),
  });
}

/**
 * The request body with model replaced by the gateway id it resolves to (a
 * "name:latest" from an Ollama client becomes the listed "name").
 * @param {Request} request the client request
 * @param {object} body Ollama request
 * @returns {Promise<{denied: Response}|{body: object}>} the denial, or the body to convert
 */
async function withResolvedModel(request, body) {
  const resolved = await resolveOllamaModelName(request, body.model);
  if (resolved.denied) return { denied: await toOllamaErrorResponse(resolved.denied) };
  return { body: { ...body, model: resolved.model } };
}

function loadOrUnloadReason(body) {
  const keepAlive = body.keep_alive;
  const unload = keepAlive === 0 || (typeof keepAlive === "string" && ZERO_DURATION.test(keepAlive.trim()));
  return unload ? "unload" : "load";
}

function jsonResponse(payload) {
  return Response.json(payload, { headers: OLLAMA_CORS_HEADERS });
}

/**
 * Run a handler and turn an exception into Ollama's {"error": "..."} 500, so an
 * Ollama client never gets the framework's HTML error page.
 * @param {string} route route name for the log line
 * @param {() => Promise<Response>} handler the request handler
 * @returns {Promise<Response>} the handler's response or the 500
 */
async function answerWithOllamaErrors(route, handler) {
  try {
    return await handler();
  } catch (error) {
    console.error("Ollama server request failed", { route, error });
    return ollamaError("internal error", INTERNAL_ERROR_STATUS);
  }
}

export function handleOllamaChat(request) {
  return answerWithOllamaErrors("/api/chat", () => answerOllamaChat(request));
}

async function answerOllamaChat(request) {
  const body = await readJsonBody(request);
  if (!body || typeof body.model !== "string" || !body.model) return ollamaError("model is required", 400);
  if (!Array.isArray(body.messages)) return ollamaError("messages is required", 400);
  // Ollama loads or unloads a model on an empty messages list; a gateway has nothing to load.
  if (body.messages.length === 0) {
    return answerLoadRequest(request, body, { message: { role: "assistant", content: "" } });
  }

  const resolved = await withResolvedModel(request, body);
  if (resolved.denied) return resolved.denied;
  await ensureTranslators();
  const payload = ollamaChatToOpenAi(resolved.body);
  const response = await handleChat(forwardAsJson(request, payload));
  if (!response.ok) return toOllamaErrorResponse(response);
  if (payload.stream) return openAiStreamToOllama(response, body.model, "chat");
  return jsonResponse(openAiToOllamaChat(await response.json(), body.model));
}

export function handleOllamaGenerate(request) {
  return answerWithOllamaErrors("/api/generate", () => answerOllamaGenerate(request));
}

async function answerOllamaGenerate(request) {
  const body = await readJsonBody(request);
  if (!body || typeof body.model !== "string" || !body.model) return ollamaError("model is required", 400);
  if (body.suffix != null && typeof body.suffix !== "string") return ollamaError("suffix must be a string", 400);
  if (body.raw != null && typeof body.raw !== "boolean") return ollamaError("raw must be a boolean", 400);
  if (body.prompt != null && typeof body.prompt !== "string") return ollamaError("prompt must be a string", 400);
  if (!body.prompt && !body.suffix && !body.images?.length) {
    return answerLoadRequest(request, body, { response: "" });
  }

  const resolved = await withResolvedModel(request, body);
  if (resolved.denied) return resolved.denied;
  await ensureTranslators();
  const payload = ollamaGenerateToOpenAi(resolved.body);
  // A chat completion cannot supply a fill-in-the-middle suffix or suppress templates.
  const local = payload.model.startsWith("ollama-local/");
  if (!local && (body.suffix || body.raw)) {
    return ollamaError("suffix and raw generation require an explicit ollama-local model", 400);
  }
  const response = await handleChat(forwardAsJson(request, payload), null, local ? resolved.body : undefined);
  if (!response.ok) return toOllamaErrorResponse(response);
  if (payload.stream) return openAiStreamToOllama(response, body.model, "generate");
  return jsonResponse(openAiToOllamaGenerate(await response.json(), body.model));
}

async function forwardEmbeddings(request, convertResponse) {
  const body = await readJsonBody(request);
  if (!body || typeof body.model !== "string" || !body.model) return ollamaError("model is required", 400);
  if ((body.input ?? body.prompt) === undefined) return ollamaError("input is required", 400);

  const resolved = await withResolvedModel(request, body);
  if (resolved.denied) return resolved.denied;
  if (body.truncate != null && typeof body.truncate !== "boolean") return ollamaError("truncate must be a boolean", 400);
  if (body.dimensions != null && (!Number.isInteger(body.dimensions) || body.dimensions < 1)) {
    return ollamaError("dimensions must be a positive integer", 400);
  }
  const local = resolved.body.model.startsWith("ollama-local/");
  if (!local && body.truncate === false) {
    return ollamaError("truncate=false requires an explicit ollama-local embedding model", 400);
  }
  const native = local ? { truncate: body.truncate, options: body.options, keep_alive: body.keep_alive } : undefined;
  const response = await handleEmbeddings(forwardAsJson(request, ollamaEmbedToOpenAi(resolved.body)), native);
  if (!response.ok) return toOllamaErrorResponse(response);
  return jsonResponse(convertResponse(await response.json(), body.model));
}

export function handleOllamaEmbed(request) {
  return answerWithOllamaErrors("/api/embed", () => forwardEmbeddings(request, openAiToOllamaEmbed));
}

export function handleOllamaEmbedding(request) {
  return answerWithOllamaErrors("/api/embeddings", () => (
    forwardEmbeddings(request, (embeddingsResponse) => openAiToOllamaEmbedding(embeddingsResponse))
  ));
}
