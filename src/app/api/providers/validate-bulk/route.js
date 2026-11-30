import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const CONCURRENCY = 5;

// Validate up to 20 pasted keys by fanning out to the single-key endpoint.
// Reusing that endpoint keeps provider-specific auth quirks in one place; the
// only job here is ordering, bounded parallelism and per-key verdicts.
export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const providerId = String(body.providerId || body.provider || "").trim();
  const raw = Array.isArray(body.keys) ? body.keys : String(body.keys || "").split(/\r?\n/);
  const keys = [...new Set(raw.map((k) => String(k).trim()).filter(Boolean))].slice(0, 20);
  if (!providerId) return NextResponse.json({ error: { message: "providerId is required" } }, { status: 400 });
  if (!keys.length) return NextResponse.json({ error: { message: "No keys supplied" } }, { status: 400 });

  const origin = new URL(request.url).origin;
  const results = new Array(keys.length);
  let cursor = 0;

  async function worker() {
    while (cursor < keys.length) {
      const i = cursor++;
      const key = keys[i];
      try {
        const res = await fetch(`${origin}/api/providers/validate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie: request.headers.get("cookie") || "" },
          body: JSON.stringify({ providerId, apiKey: key, key }),
          signal: AbortSignal.timeout(30000),
        });
        const data = await res.json().catch(() => ({}));
        results[i] = {
          index: i,
          key: key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "…",
          ok: res.ok && data.valid !== false && !data.error,
          status: res.status,
          message: data.error?.message || data.message || data.reason || (res.ok ? "Valid" : "Rejected"),
        };
      } catch (err) {
        results[i] = { index: i, key: key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "…", ok: false, status: 0, message: err?.message || "Request failed" };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, keys.length) }, worker));
  return NextResponse.json({
    total: keys.length,
    valid: results.filter((r) => r.ok).length,
    invalid: results.filter((r) => !r.ok).length,
    results,
  });
}
