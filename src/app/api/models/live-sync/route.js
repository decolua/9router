import { NextResponse } from "next/server";
import { getSyncStatus, syncAllProviderModels, getAllSyncedProviders, TARGET_CATEGORIES } from "@/lib/modelSync/liveSync.js";

export const dynamic = "force-dynamic";

// GET /api/models/live-sync - daily provider model sync status and per-provider summary.
export async function GET() {
  const rows = await getAllSyncedProviders().catch(() => ({}));
  const items = Object.values(rows || {})
    .filter((r) => r && TARGET_CATEGORIES.has(r.category))
    .map((r) => ({
      id: r.id,
      category: r.category,
      source: r.source,
      count: r.count ?? (Array.isArray(r.models) ? r.models.length : 0),
      syncedAt: r.syncedAt || null,
      error: r.error || null,
    }))
    .sort((a, b) => a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
  return NextResponse.json({ ...getSyncStatus(), providers: items });
}

// POST /api/models/live-sync - run one sync pass now.
export async function POST() {
  const result = await syncAllProviderModels();
  if (!result) {
    return NextResponse.json({ error: "Sync already running or failed" }, { status: 503 });
  }
  return NextResponse.json({ success: true, result, state: getSyncStatus() });
}
