import { NextResponse } from "next/server";
import { getAlertEvents } from "@/lib/db/repos/alertEventsRepo.js";

export const dynamic = "force-dynamic";

// GET /api/alerts?event=&limit= — Alert log (last 7 days)
export async function GET(request) {
  try {
    const sp = new URL(request.url).searchParams;
    return NextResponse.json({ events: await getAlertEvents({ event: sp.get("event"), limit: sp.get("limit") }) });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
