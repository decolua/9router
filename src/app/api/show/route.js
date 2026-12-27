// OLLAMA SERVER (role 2 of the map at the top of open-sse/services/ollamaServer.js): POST /api/show, model details.
import { findModelEntry, toOllamaShow } from "open-sse/services/ollamaModelInfo.js";
import { listModelsForOllamaClient } from "@/sse/services/ollamaModelCatalog.js";
import { toOllamaErrorResponse } from "open-sse/services/ollamaServer.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "*"
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

function errorResponse(message, status) {
  return Response.json({ error: message }, { status, headers: CORS_HEADERS });
}

// Ollama-compatible model details (context length, capabilities). Access follows
// /v1/models and /api/tags: the model must be on the list the calling key may use.
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("invalid JSON body", 400);
  }
  const requestedName = body?.model ?? body?.name;
  if (typeof requestedName !== "string" || !requestedName) {
    return errorResponse("model is required", 400);
  }

  try {
    // An expired or over-limit key gets the denial, not the catalog.
    const listed = await listModelsForOllamaClient(request);
    if (listed.denied) return toOllamaErrorResponse(listed.denied);
    const entry = findModelEntry(listed.models, requestedName);
    if (!entry) return errorResponse(`model '${requestedName}' not found`, 404);
    return Response.json(toOllamaShow(entry), { headers: CORS_HEADERS });
  } catch (error) {
    console.log("Error building Ollama show:", error);
    return errorResponse("internal error", 500);
  }
}
