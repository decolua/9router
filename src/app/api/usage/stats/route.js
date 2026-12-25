import { NextResponse } from "next/server";
import { getUsageStats } from "@/lib/usageDb";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";
import { getApiKeyById } from "@/lib/db/repos/apiKeysRepo.js";

const VALID_PERIODS = new Set(["today", "24h", "7d", "30d", "60d", "all"]);

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const period = searchParams.get("period") || "7d";

    if (!VALID_PERIODS.has(period)) {
      return NextResponse.json({ error: "Invalid period" }, { status: 400 });
    }

    const ctx = await getSessionContext();
    let filterApiKey = ctx.apiKeyFilter;
    const keyId = searchParams.get("keyId");
    if (keyId && !ctx.apiKeyFilter) {
      const target = await getApiKeyById(keyId);
      if (!target) {
        return NextResponse.json({ error: "API key not found" }, { status: 404 });
      }
      filterApiKey = target.key;
    }
    const stats = await getUsageStats(period, filterApiKey, ctx.allowedModels);
    return NextResponse.json(stats);
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return NextResponse.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
