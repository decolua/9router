import { handleFetch } from "@/sse/handlers/fetch.js";

/**
 * DeepSeek Fetch API compatible adapter.
 *
 * The DSH harness (`web-deepseek-api` plugin) posts `{url}` to `{base}/fetch`
 * and reads `{content: "<markdown>"}`. 9router's native `/v1/web/fetch` takes
 * `{provider, url, format}` and returns `{content: {format, text, length}}`.
 * This route maps between the two shapes so the harness can point
 * `fetchBaseURL` at `http://localhost:20128/v1/tools`.
 *
 * Default provider: env `WEB_FETCH_PROVIDER`, else `firecrawl` (existing
 * connection). Any 9router fetch provider id or combo name may be passed as
 * `provider` in the request body to override.
 */

const DEFAULT_FETCH_PROVIDER = process.env.WEB_FETCH_PROVIDER || "firecrawl";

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

  const provider = body.provider || DEFAULT_FETCH_PROVIDER;
  const upstream = new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: JSON.stringify({ provider, url: body.url, format: "markdown" })
  });

  const res = await handleFetch(upstream);
  const json = await res.json().catch(() => null);

  if (res.status !== 200 || !json) {
    const message = json?.error?.message || (typeof json?.error === "string" ? json.error : null) || `Fetch failed (${res.status})`;
    return Response.json({ error: { message: String(message), code: res.status } }, { status: res.status || 502 });
  }

  const text = typeof json.content === "string" ? json.content : json.content?.text;
  if (typeof text !== "string") {
    return Response.json({ error: { message: "Fetch returned no usable content", code: 502 } }, { status: 502 });
  }

  return Response.json({ content: text });
}
