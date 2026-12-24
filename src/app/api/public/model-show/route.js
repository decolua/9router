import { NextResponse } from "next/server";
import { listModelShow } from "@/lib/db/repos/modelShowRepo.js";

export const dynamic = "force-dynamic";

// Public, read-only view of the curated catalog (active rows only, no secrets).
export async function GET() {
  try {
    const rows = await listModelShow({ activeOnly: true });
    const data = rows.map((e) => ({
      id: e.modelId,
      name: e.displayName,
      category: e.category,
      source_type: e.sourceType,
      provider: e.providerAlias,
      description: e.description,
    }));
    return NextResponse.json(
      { object: "list", data },
      { headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=60", "Access-Control-Allow-Origin": "*" } }
    );
  } catch (e) {
    return NextResponse.json({ object: "list", data: [], error: "unavailable" }, { status: 200, headers: { "X-Models-Source": "fallback-empty" } });
  }
}
