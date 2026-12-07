import { NextResponse } from "next/server";
import { getRequest, extractSystemPrompt } from "@/lib/requestDebug.js";

export const dynamic = "force-dynamic";

export async function GET(_req, { params }) {
  const entry = getRequest(params.id);
  if (!entry) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ entry, systemPrompt: extractSystemPrompt(entry.body) });
}
