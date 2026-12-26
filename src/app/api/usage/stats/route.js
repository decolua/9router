import { NextResponse } from "next/server";
import { getUsageStats } from "@/lib/usageDb";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";
import { getApiKeyById } from "@/lib/db/repos/apiKeysRepo.js";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const query = parseUsageQuery(request);
    if (query.error) {
      return NextResponse.json({ error: query.error }, { status: 400 });
    }
    const { period, keyId } = query;

    const ctx = await getSessionContext();
    let filterApiKey = ctx.apiKeyFilter;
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
