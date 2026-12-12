import { NextResponse } from "next/server";
import { validateApiKey } from "@/lib/localDb";
import { getQuotaSnapshot } from "@/shared/services/quotaSnapshot";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const HEADERS = { "Cache-Control": "no-store" };
const ID_PATTERN = /^[\w.:-]{1,80}$/;

// Header only. A key in the query string would end up in access logs and proxies.
function extractApiKey(request) {
  const auth = request.headers.get("authorization");
  if (auth && /^bearer /i.test(auth)) return auth.slice(7).trim();
  return request.headers.get("x-api-key")?.trim() || null;
}

/**
 * GET /v1/quota — what is left on every active account.
 *
 * Needs an API key: `Authorization: Bearer <key>` or `x-api-key: <key>`. Checked
 * here as well as by the proxy guard, which also lets loopback callers and CLI
 * tokens through; this route is for API keys only.
 *
 * Query:
 *   provider=<id>      only that provider's accounts (e.g. codex, claude)
 *   connection=<id>    only that account
 *
 * Usage is read from each provider at most once every 10 minutes, however often
 * this is called; `fetchedAt` on each account says how old its figures are.
 */
export async function GET(request) {
  const key = extractApiKey(request);
  let allowed = false;
  try {
    allowed = key ? await validateApiKey(key) : false;
  } catch (error) {
    console.warn("[Quota API] key check failed:", error.message);
    return NextResponse.json({ error: "Failed to read quota" }, { status: 500, headers: HEADERS });
  }
  if (!allowed) {
    return NextResponse.json(
      { error: "A valid API key is required" },
      { status: 401, headers: { ...HEADERS, "WWW-Authenticate": "Bearer" } },
    );
  }

  const params = new URL(request.url).searchParams;
  const provider = params.get("provider");
  const connectionId = params.get("connection");
  for (const [name, value] of [["provider", provider], ["connection", connectionId]]) {
    if (value !== null && !ID_PATTERN.test(value)) {
      return NextResponse.json({ error: `Invalid ${name}` }, { status: 400, headers: HEADERS });
    }
  }

  try {
    const snapshot = await getQuotaSnapshot({
      provider: provider || undefined,
      connectionId: connectionId || undefined,
    });
    return NextResponse.json(snapshot, { headers: HEADERS });
  } catch (error) {
    console.warn("[Quota API] snapshot failed:", error.message);
    return NextResponse.json({ error: "Failed to read quota" }, { status: 500, headers: HEADERS });
  }
}
