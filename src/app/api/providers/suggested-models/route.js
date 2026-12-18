import { NextResponse } from "next/server";
import { FILTERS } from "./filters.js";
import REGISTRY from "open-sse/providers/registry/index.js";

const PUBLIC_OPENAI_CATALOG_URLS = new Set(
  REGISTRY.filter((entry) => entry.modelsFetcher?.type === "openai")
    .map((entry) => entry.modelsFetcher.url)
);

export const dynamic = "force-dynamic";

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get("url");
  const type = searchParams.get("type");

  if (!url || !type) {
    return NextResponse.json({ error: "Missing url or type" }, { status: 400 });
  }

  // Do not expand this URL-fetching endpoint's SSRF surface for the generic parser.
  if (type === "openai" && !PUBLIC_OPENAI_CATALOG_URLS.has(url)) {
    return NextResponse.json({ error: "Unsupported model catalogue URL" }, { status: 400 });
  }

  const filter = FILTERS[type];
  if (!filter) {
    return NextResponse.json({ error: "Unknown filter type" }, { status: 400 });
  }

  try {
    const res = type === "openai"
      ? await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000) })
      : await fetch(url);
    if (!res.ok) {
      return NextResponse.json({ data: [] });
    }
    const json = await res.json();
    const raw = json.data ?? json.models ?? json;
    // Object-shaped catalogs (minimax-code's {providers:[…]}) ride in as a
    // single-element array so every filter keeps an array input contract.
    const data = filter(Array.isArray(raw) ? raw : typeof raw === "object" && raw !== null ? [raw] : []);
    return NextResponse.json({ data });
  } catch {
    return NextResponse.json({ data: [] });
  }
}
