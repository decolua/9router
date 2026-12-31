import { NextResponse } from "next/server";
import { getApiKeys, createApiKey } from "@/lib/localDb";
import { getApiKeyPeriodUsage, getApiKeyUsageSummaries } from "@/lib/db/index.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { requireDashboardApiAccess } from "@/dashboardGuard";
import { keyLimitStatus, validateKeyLimitInput } from "@/shared/utils/keyLimits.js";

export const dynamic = "force-dynamic";

// GET /api/keys - List API keys
export async function GET(request) {
  const denied = await requireDashboardApiAccess(request);
  if (denied) return denied;
  try {
    const keys = await getApiKeys();
    // The key list must still load if usage aggregation fails.
    const summaries = await getApiKeyUsageSummaries().catch((error) => {
      console.log("Error fetching key usage:", error);
      return null;
    });
    // Current-period usage for the dashboard meter; only keys with a limit/expiry.
    for (const k of keys) {
      const usage = k.limit ? await getApiKeyPeriodUsage(k.key, k.limit.reset) : null;
      k.limitStatus = keyLimitStatus(k, usage);
      // null = never used; left undefined when usage could not be read.
      if (summaries) k.usage = summaries.get(k.key) || null;
    }
    return NextResponse.json({ keys });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  const denied = await requireDashboardApiAccess(request);
  if (denied) return denied;
  try {
    const body = await request.json();
    const { name } = body;

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    const limits = validateKeyLimitInput(body);
    if (!limits.ok) return NextResponse.json({ error: limits.error }, { status: 400 });

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name, machineId, limits.value);

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      machineId: apiKey.machineId,
    }, { status: 201 });
  } catch (error) {
    console.log("Error creating key:", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
