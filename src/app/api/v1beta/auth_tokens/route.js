import { createGeminiLiveToken } from "@/sse/handlers/geminiLiveToken.js";

export const runtime = "nodejs";

export async function POST(request) {
  return createGeminiLiveToken(request);
}
