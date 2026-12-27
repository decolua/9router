import { NextResponse } from "next/server";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";
import { backfillUsageMemory, listUsageMemory } from "@/lib/db/repos/usageMemoryRepo.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await getSessionContext();
    await backfillUsageMemory();
    const items = await listUsageMemory(60);
    return NextResponse.json({ items, count: items.length });
  } catch (error) {
    console.error("[API] Failed to load usage memory:", error);
    return NextResponse.json({ error: "Failed to load usage memory" }, { status: 500 });
  }
}
