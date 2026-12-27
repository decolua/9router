import { handleSearch, handleSearchGet } from "@/sse/handlers/search.js";

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

/**
 * GET /v1/search - SearXNG-compatible web search endpoint.
 * Query params: q (required), format=json, max_results, provider (defaults to searxng).
 * Returns SearXNG-shaped JSON: { query, number_of_results, results: [{ title, url, content, publishedDate }] }.
 */
export async function GET(request) {
  return await handleSearchGet(request);
}

/**
 * POST /v1/search - Web search endpoint
 */
export async function POST(request) {
  return await handleSearch(request);
}
