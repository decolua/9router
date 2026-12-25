import { NextResponse } from "next/server";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";
import { getApiKeys } from "@/lib/db/repos/apiKeysRepo.js";
import { getAdapter } from "@/lib/db/driver.js";

export const dynamic = "force-dynamic";

function maskKey(key) {
  if (!key) return "";
  if (key.length <= 10) return `${key.slice(0, 3)}••••`;
  return `${key.slice(0, 8)}••••${key.slice(-4)}`;
}

// GET /api/usage/keys - usage report across all configured keys, including
// unused ones. Key sessions only see their own key.
export async function GET(request) {
  try {
    const ctx = await getSessionContext();
    if (!ctx.session) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }
    const { searchParams } = new URL(request.url);
    const period = searchParams.get("period") || "all";
    const cutoff = period === "today" ? new Date(new Date().setHours(0, 0, 0, 0)).toISOString()
      : period === "24h" ? new Date(Date.now() - 86400000).toISOString()
      : period === "7d" ? new Date(Date.now() - 7 * 86400000).toISOString()
      : period === "30d" ? new Date(Date.now() - 30 * 86400000).toISOString()
      : period === "60d" ? new Date(Date.now() - 60 * 86400000).toISOString()
      : null;

    const allKeys = await getApiKeys();
    const keys = ctx.apiKeyFilter ? allKeys.filter((k) => k.key === ctx.apiKeyFilter) : allKeys;
    const db = await getAdapter();
    const where = cutoff ? ["timestamp >= ?"] : [];
    const params = cutoff ? [cutoff] : [];
    if (ctx.apiKeyFilter) {
      where.push("apiKey = ?");
      params.push(ctx.apiKeyFilter);
    }
    const rows = db.all(
      `SELECT apiKey, COUNT(*) AS requests,
              COALESCE(SUM(promptTokens), 0) AS promptTokens,
              COALESCE(SUM(completionTokens), 0) AS completionTokens,
              COALESCE(SUM(cost), 0) AS cost,
              MAX(timestamp) AS lastUsed
       FROM usageHistory ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       GROUP BY apiKey`,
      params
    );
    const byKey = new Map(rows.map((r) => [r.apiKey, r]));

    return NextResponse.json({
      period,
      keys: keys.map((k) => {
        const r = byKey.get(k.key);
        return {
          id: k.id,
          name: k.name,
          keyMasked: maskKey(k.key),
          isActive: k.isActive,
          createdAt: k.createdAt,
          expiresAt: k.expiresAt || null,
          allowedModels: k.allowedModels || "*",
          tokenLimit: k.tokenLimit || 0,
          usedTokens: k.usedTokens || 0,
          requests: r?.requests || 0,
          promptTokens: r?.promptTokens || 0,
          completionTokens: r?.completionTokens || 0,
          totalTokens: (r?.promptTokens || 0) + (r?.completionTokens || 0),
          cost: r?.cost || 0,
          lastUsed: r?.lastUsed || null,
        };
      }).sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name)),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[API] Failed to get usage keys:", error);
    return NextResponse.json({ error: "Failed to fetch usage keys" }, { status: 500 });
  }
}
