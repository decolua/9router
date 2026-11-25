import { handleSearch } from "@/sse/handlers/search.js";

/**
 * DeepSeek Search API compatible adapter.
 *
 * The DSH harness (`web-deepseek-api` plugin) posts `{query, count, ...}` to
 * `{base}/search` and reads `{results: [{url, title, snippet, summary?, date}]}`.
 * 9router's native `/v1/search` takes `{provider, query, max_results}` and
 * returns unified results with `published_at` / `content.text`. This route
 * maps between the two shapes so the harness can point `searchBaseURL` at
 * `http://localhost:20128/v1/tools`.
 *
 * Default provider: env `WEB_SEARCH_PROVIDER`, else `gemini` (chat-based
 * search over an existing connection). Any 9router search provider id or
 * combo name may be passed as `provider` in the request body to override.
 */

const DEFAULT_SEARCH_PROVIDER = process.env.WEB_SEARCH_PROVIDER || "gemini";

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: { message: "Invalid JSON body", code: 400 } }, { status: 400 });
  }

  const provider = body.provider || DEFAULT_SEARCH_PROVIDER;
  const upstream = new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: JSON.stringify({
      provider,
      query: body.query,
      ...(Number.isInteger(body.count) && body.count > 0 ? { max_results: body.count } : {})
    })
  });

  const res = await handleSearch(upstream);
  const json = await res.json().catch(() => null);

  if (res.status !== 200 || !json || !Array.isArray(json.results)) {
    const message = json?.error?.message || (typeof json?.error === "string" ? json.error : null) || `Search failed (${res.status})`;
    return Response.json({ error: { message: String(message), code: res.status } }, { status: res.status || 502 });
  }

  return Response.json({
    results: json.results.map((r) => ({
      url: r.url,
      title: r.title || "",
      snippet: r.snippet || "",
      ...(r.content && typeof r.content.text === "string" && r.content.text.length > 0 ? { summary: r.content.text } : {}),
      date: r.published_at ?? null
    }))
  });
}
