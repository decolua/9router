import { NextResponse } from "next/server";
import { listModelShow, addModelShowEntries } from "@/lib/db/repos/modelShowRepo.js";

export const dynamic = "force-dynamic";

// GET /api/model-show — every curated row (dashboard auth enforced by the guard).
export async function GET() {
  try {
    return NextResponse.json({ models: await listModelShow() });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}

// POST /api/model-show — { entries: [{ modelId, displayName?, sourceType?, category?, ... }] }
export async function POST(request) {
  try {
    const body = await request.json();
    const entries = Array.isArray(body?.entries) ? body.entries : body?.modelId ? [body] : [];
    if (!entries.length) return NextResponse.json({ error: "entries required" }, { status: 400 });
    if (entries.length > 500) return NextResponse.json({ error: "too many entries (max 500)" }, { status: 400 });
    const result = await addModelShowEntries(entries);
    return NextResponse.json({ ...result, models: await listModelShow() }, { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}
