import { handleOpenAIVoiceHttp } from "@/sse/handlers/realtimeHttp.js";

export const runtime = "nodejs";

export async function POST(request, { params }) {
  return handleOpenAIVoiceHttp(request, "live", (await params).voice);
}

export async function GET(request, { params }) {
  return handleOpenAIVoiceHttp(request, "live", (await params).voice);
}
