import { handleRerank } from "@/sse/handlers/rerank.js";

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

export async function POST(request) {
  return handleRerank(request);
}
