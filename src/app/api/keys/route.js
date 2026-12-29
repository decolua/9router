import { NextResponse } from "next/server";
import { getApiKeys, createApiKey } from "@/lib/localDb";
import { getApiKeyPeriodUsage } from "@/lib/db/index.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { RoutingError } from "@/shared/utils/accountRouting.js";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { keyLimitStatus, validateKeyLimitInput } from "@/shared/utils/keyLimits.js";

export const dynamic = "force-dynamic";

// GET /api/keys - List API keys
export async function GET() {
  try {
    const keys = await getApiKeys();
    // Current-period usage for the dashboard meter; only keys with a limit/expiry.
    for (const k of keys) {
      const usage = k.limit ? await getApiKeyPeriodUsage(k.key, k.limit.reset) : null;
      k.limitStatus = keyLimitStatus(k, usage);
    }
    return NextResponse.json({ keys });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  try {
    const body = await request.json();
    const { name } = body;

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    const limits = validateKeyLimitInput(body);
    if (!limits.ok) return NextResponse.json({ error: limits.error }, { status: 400 });

    if (body.routing !== undefined) limits.value.routing = body.routing;
    if (body.access !== undefined) {
      const checked = validateKeyAccessInput(body.access);
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
      limits.value.access = checked.value;
    }
    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name, machineId, limits.value);

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      routing: apiKey.routing,
      machineId: apiKey.machineId,
    }, { status: 201 });
  } catch (error) {
    if (error instanceof RoutingError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.log("Error creating key:", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
