// OLLAMA SERVER (role 2 of the map at the top of open-sse/services/ollamaServer.js): HEAD and POST /api/blobs/:digest.
import { ollamaPreflight, ollamaUnsupported, ollamaUnsupportedHead } from "@/sse/handlers/ollamaServer.js";

export const OPTIONS = ollamaPreflight;

export async function HEAD() {
  return ollamaUnsupportedHead("HEAD /api/blobs");
}

export async function POST() {
  return ollamaUnsupported("POST /api/blobs");
}
