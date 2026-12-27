// OLLAMA SERVER (role 2 of the map at the top of open-sse/services/ollamaServer.js): DELETE /api/delete.
import { ollamaPreflight, ollamaUnsupported } from "@/sse/handlers/ollamaServer.js";

export const OPTIONS = ollamaPreflight;

export async function DELETE() {
  return ollamaUnsupported("DELETE /api/delete");
}

export async function POST() {
  return ollamaUnsupported("POST /api/delete");
}
