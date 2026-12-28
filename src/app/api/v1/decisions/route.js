import { handleDecisions } from "@/sse/handlers/decisions.js";

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

/**
 * POST /v1/decisions - Decisions API endpoint (supports combo expansion)
 */
export async function POST(request) {
  return await handleDecisions(request);
}
