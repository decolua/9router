import { NextResponse } from "next/server";
import { fetchUpstreamModelsWithFallback } from "@/lib/upstreamModelsFallback.js";

export const dynamic = "force-dynamic";

// POST /api/model-show/discover — probe an upstream baseUrl with sequential fallback.
export async function POST(request) {
  try {
    const body = await request.json();
    const baseUrl = String(body?.baseUrl || "").trim();
    if (!baseUrl) {
      return NextResponse.json({ error: "baseUrl is required" }, { status: 400 });
    }
    const result = await fetchUpstreamModelsWithFallback({
      baseUrl,
      apiKey: String(body?.apiKey || "").trim(),
      providerPrefix: String(body?.providerPrefix || "").trim(),
    });
    return NextResponse.json(result, {
      headers: { "X-Models-Source": result.source },
    });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}
