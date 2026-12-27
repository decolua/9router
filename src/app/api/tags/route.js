import { toOllamaTags } from "open-sse/services/ollamaTags.js";
import { listModelsForOllamaClient } from "@/sse/services/ollamaModelCatalog.js";
import { toOllamaErrorResponse } from "open-sse/services/ollamaServer.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*"
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

// Ollama-compatible model list: chat and embedding models. Access follows /v1/models:
// the dashboard guard treats this path like /v1 (open on loopback, API key remote)
// and the list is filtered by what the calling key may use.
export async function GET(request) {
  try {
    // An expired or over-limit key gets the denial, not the catalog.
    const listed = await listModelsForOllamaClient(request, { discovery: true });
    if (listed.denied) return toOllamaErrorResponse(listed.denied);
    return Response.json(toOllamaTags(listed.models), { headers: CORS_HEADERS });
  } catch (error) {
    console.log("Error building Ollama tags:", error);
    return Response.json({ error: "internal error" }, { status: 500, headers: CORS_HEADERS });
  }
}

