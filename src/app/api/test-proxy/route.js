import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const H = { "Cache-Control": "no-store" };
const DEFAULT_TIMEOUT_MS = 15000;

// Probe an upstream through a proxy (or directly) so an operator can tell
// "provider is down" from "my proxy is down" without wiring a real key.
// Body: { url, proxyUrl?, method?, headers?, timeoutMs? }
export async function POST(request) {
  let undici;
  try {
    undici = await import("undici");
  } catch {
    return NextResponse.json(
      { success: false, error: "undici is not installed; proxy probing unavailable" },
      { status: 501, headers: H }
    );
  }

  try {
    const body = await request.json().catch(() => ({}));
    const url = String(body?.url || "").trim();
    if (!/^https?:\/\//i.test(url)) {
      return NextResponse.json({ success: false, error: "url must be http(s)" }, { status: 400, headers: H });
    }
    const proxyUrl = String(body?.proxyUrl || "").trim();
    const method = String(body?.method || "GET").toUpperCase();
    const timeoutMs = Math.min(Math.max(Number(body?.timeoutMs) || DEFAULT_TIMEOUT_MS, 1000), 60000);
    const headers = body?.headers && typeof body.headers === "object" ? body.headers : {};

    const dispatcher = proxyUrl
      ? new undici.ProxyAgent({ uri: proxyUrl, requestTls: { rejectUnauthorized: false }, proxyTls: { rejectUnauthorized: false } })
      : new undici.Agent();

    const started = Date.now();
    try {
      const res = await undici.fetch(url, {
        method,
        headers,
        dispatcher,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "manual",
      });
      const elapsedMs = Date.now() - started;
      const text = await res.text().catch(() => "");
      return NextResponse.json(
        {
          success: true,
          ok: res.status < 400,
          status: res.status,
          statusText: res.statusText,
          elapsedMs,
          proxied: Boolean(proxyUrl),
          bytes: text.length,
          bodyPreview: text.slice(0, 400),
        },
        { headers: H }
      );
    } finally {
      await dispatcher.close?.().catch?.(() => {});
    }
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error?.message || String(error),
        cause: error?.cause?.code || null,
      },
      { status: 500, headers: H }
    );
  }
}
