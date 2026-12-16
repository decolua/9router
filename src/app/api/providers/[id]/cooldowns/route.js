import { NextResponse } from "next/server";
import { getCooldownEvents } from "@/lib/db/repos/cooldownEventsRepo.js";

export const dynamic = "force-dynamic";

// GET /api/providers/[id]/cooldowns?connectionId=&limit= — Cooldown history (last 7 days)
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const sp = new URL(request.url).searchParams;
    const events = await getCooldownEvents({ provider: id, connectionId: sp.get("connectionId"), limit: sp.get("limit") });
    return NextResponse.json({ events });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
