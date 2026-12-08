import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

function toRawUrl(url) {
  const u = String(url || "").trim();
  if (!u) return "";
  const gh = u.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (gh) return `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}/${gh[4]}`;
  if (/^https?:\/\//.test(u)) return u;
  return "";
}

export async function POST(req) {
  let body = {};
  try { body = await req.json(); } catch { /* empty */ }
  const raw = toRawUrl(body.sourceUrl);
  if (!raw) return NextResponse.json({ error: "Only https links to a raw file or a GitHub blob are supported" }, { status: 400 });
  try {
    const res = await fetch(raw, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return NextResponse.json({ error: `Fetch failed (${res.status})` }, { status: 400 });
    const content = (await res.text()).slice(0, 200_000);
    return NextResponse.json({ content });
  } catch {
    return NextResponse.json({ error: "Could not fetch that link" }, { status: 400 });
  }
}
