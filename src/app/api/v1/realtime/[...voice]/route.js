import { handleOpenAIVoiceHttp } from "@/sse/handlers/realtimeHttp.js";

export const runtime = "nodejs";

export async function POST(request, { params }) {
  return handleOpenAIVoiceHttp(request, "realtime", (await params).voice);
}
