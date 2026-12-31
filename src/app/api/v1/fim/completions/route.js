import { handleFim } from "@/sse/handlers/fim.js";

export const runtime = "nodejs";

export function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

export function POST(request) {
  return handleFim(request);
}
