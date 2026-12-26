import { NextResponse } from "next/server";
import { GET as getConnectionUsage } from "@/app/api/usage/[connectionId]/route.js";
import { getApiKeys, getProviderConnections } from "@/lib/db/index.js";
import { getCostByKey } from "@/lib/usageDb";

export const dynamic = "force-dynamic";

const TTL_MS = 300_000;
const WEEK_MS = 7 * 86_400_000;

let cache = { expiresAt: 0, value: null };

async function readShares() {
  const [connections, keys] = await Promise.all([getProviderConnections({ provider: "claude", isActive: true }), getApiKeys()]);
  const accounts = await Promise.all(connections.map(async ({ id: connectionId }) => {
    // The existing handler refreshes an expired token before it reads the quota.
    const response = await getConnectionUsage(new Request("http://localhost/api/usage"), { params: Promise.resolve({ connectionId }) });
    const weekly = (await response.json())?.quotas?.["weekly (7d)"];
    if (typeof weekly?.used !== "number" || !weekly.resetAt) return null;
    const costs = await getCostByKey("claude", connectionId, new Date(new Date(weekly.resetAt) - WEEK_MS).toISOString());
    const total = [...costs.values()].reduce((sum, cost) => sum + cost, 0);
    const byKey = Object.fromEntries(keys.map(({ id, key }) => [id, total > 0 ? (weekly.used * (costs.get(key) || 0)) / total : 0]));
    return { used: weekly.used, resetAt: weekly.resetAt, byKey };
  }));
  return accounts.filter(Boolean);
}

/**
 * Per Claude account: percent of the weekly limit used, and each API key id's part of it. The part is an estimate:
 * Anthropic reports one number per account, so it is divided by cost. Cached, so page refreshes do not reach Anthropic.
 */
export async function GET() {
  try {
    if (cache.expiresAt <= Date.now()) cache = { expiresAt: Date.now() + TTL_MS, value: readShares() };
    return NextResponse.json(await cache.value);
  } catch (error) {
    console.error("[API] Failed to get Claude shares:", error);
    return NextResponse.json({ error: "Failed to fetch Claude shares" }, { status: 500 });
  }
}
