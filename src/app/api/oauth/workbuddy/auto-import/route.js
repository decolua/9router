import { NextResponse } from "next/server";
import { readLocalWorkBuddyToken } from "@/lib/oauth/providers/workbuddy.js";
import { createProviderConnection, getProviderConnections, updateProviderConnection } from "@/models";

export async function GET() {
  try {
    const data = readLocalWorkBuddyToken();
    if (!data) {
      return NextResponse.json({
        found: false,
        error: "WorkBuddy session not found. Please ensure WorkBuddy AI is installed and you are logged in.",
      });
    }

    return NextResponse.json({
      found: true,
      email: data.email,
      nickname: data.nickname,
      uid: data.uid,
      filePath: data.filePath,
      hasAccessToken: !!data.accessToken,
    });
  } catch (err) {
    return NextResponse.json({ found: false, error: err.message }, { status: 500 });
  }
}

export async function POST() {
  try {
    const local = readLocalWorkBuddyToken();
    if (!local) {
      return NextResponse.json({ error: "No local WorkBuddy session found" }, { status: 404 });
    }

    // 9router 0.5.91 reaches the database through the repo API (the raw `db`
    // handle 0.5.65-extra imported was never exported, so this route failed).
    const fields = {
      authType: "oauth",
      accessToken: local.accessToken,
      refreshToken: local.refreshToken,
      expiresAt: new Date(Date.now() + (Number(local.expiresIn) || 3600) * 1000).toISOString(),
      name: local.nickname || local.email || "WorkBuddy AI",
      email: local.email || null,
      providerSpecificData: { uid: local.uid || null, nickname: local.nickname || null },
      isActive: true,
      testStatus: "active",
    };
    const [existing] = await getProviderConnections({ provider: "workbuddy" });
    if (existing) {
      await updateProviderConnection(existing.id, fields);
      return NextResponse.json({ success: true, id: existing.id, action: "updated" });
    }
    const created = await createProviderConnection({ provider: "workbuddy", ...fields });
    return NextResponse.json({ success: true, id: created.id, action: "created" });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
