import { NextResponse } from "next/server";
import { isLocalRequest } from "@/dashboardGuard.js";
import { handleSearch } from "@/sse/handlers/search.js";

const DEFAULT_MAX_RESULTS = 10;

/**
 * SearXNG-compatible facade over /v1/search: GET .../searxng/<combo|provider>/search?q=...&format=json.
 * SearXNG clients send no credentials, so the facade serves loopback callers only
 * (real socket address stamped by custom-server.js); proxied, tunneled and LAN callers get 401.
 */
export async function GET(request, { params }) {
  if (!isLocalRequest(request)) {
    return NextResponse.json({ error: "SearXNG facade is loopback-only" }, { status: 401 });
  }

  const { combo } = await params;
  const url = new URL(request.url);
  const query = url.searchParams.get("q");
  if (!query || !query.trim()) {
    return NextResponse.json({ error: "Missing required parameter: q" }, { status: 400 });
  }

  const searchRequest = new Request(url, {
    method: "POST",
    headers: request.headers,
    body: JSON.stringify({ model: combo, query, max_results: DEFAULT_MAX_RESULTS }),
  });
  const response = await handleSearch(searchRequest, { trustedLocal: true });
  if (!response.ok) return response;

  const data = await response.json();
  const results = (data.results || []).map((r) => ({
    url: r.url,
    title: r.title || r.url,
    content: r.snippet || r.content || "",
    engine: data.provider,
  }));
  return NextResponse.json({ query, number_of_results: results.length, results });
}
