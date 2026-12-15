import { NextResponse } from "next/server";
import { getApiKeys, createApiKey } from "@/lib/localDb";
import { getApiKeyPeriodUsage } from "@/lib/db/index.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { resolveKeyAccessInput } from "@/shared/utils/keyAccess";
import { keyLimitStatus, validateKeyLimitInput } from "@/shared/utils/keyLimits.js";

import { API_KEY_NAME_MAX_LENGTH } from "@/shared/constants/apiKeys.js";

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
    const { name, tokenLimit } = body;

    if (typeof name !== "string" || !name.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    if (name.trim().length > API_KEY_NAME_MAX_LENGTH) {
      return NextResponse.json({ error: `Name must be ${API_KEY_NAME_MAX_LENGTH} characters or fewer` }, { status: 400 });
    }
    const checked = resolveKeyAccessInput(body);
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    if (tokenLimit !== undefined && (!Number.isSafeInteger(tokenLimit) || tokenLimit < 0)) {
      return NextResponse.json({ error: "tokenLimit must be a non-negative integer" }, { status: 400 });
    }

    const limits = validateKeyLimitInput(body);
    if (!limits.ok) return NextResponse.json({ error: limits.error }, { status: 400 });

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name.trim(), machineId, {
      ...limits.value,
      tokenLimit,
      access: checked.value,
    });

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      machineId: apiKey.machineId,
      tokenLimit: apiKey.tokenLimit,
      usedTokens: apiKey.usedTokens,
      access: apiKey.access,
      limit: apiKey.limit,
      expiresAt: apiKey.expiresAt,
      createdAt: apiKey.createdAt,
    }, { status: 201 });
  } catch (error) {
    console.log("Error creating key:", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
