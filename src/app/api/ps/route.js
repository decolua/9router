// OLLAMA SERVER (role 2 of the map at the top of open-sse/services/ollamaServer.js): GET /api/ps.
import { OLLAMA_CORS_HEADERS } from "open-sse/services/ollamaServer.js";
import { ollamaPreflight } from "@/sse/handlers/ollamaServer.js";

export const OPTIONS = ollamaPreflight;

// The gateway keeps no model loaded in memory, so the honest answer is an empty list.
export async function GET() {
  return Response.json({ models: [] }, { headers: OLLAMA_CORS_HEADERS });
}
