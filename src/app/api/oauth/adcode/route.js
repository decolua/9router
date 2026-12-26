import { NextResponse } from "next/server";
import {
  startAdcodeGithubSession,
  pollAdcodeGithubSession,
  cancelAdcodeSession,
} from "@/lib/oauth/services/adcode.js";

export const dynamic = "force-dynamic";

/**
 * ADCode GitHub Device Flow Authentication API
 * - POST   /api/oauth/adcode              -> start ("start" | "start_github") or poll ("poll_github" | "poll")
 * - DELETE /api/oauth/adcode?state=...    -> cancel active GitHub Device Flow session & clear timer
 */
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const action = body?.action || "start_github";

    if (action === "start" || action === "start_github") {
      const session = await startAdcodeGithubSession();
      return NextResponse.json({
        success: true,
        ...session,
      });
    }

    if (action === "poll_github" || action === "poll") {
      const result = await pollAdcodeGithubSession(body?.state || "");
      return NextResponse.json(result, {
        headers: { "Cache-Control": "no-store" },
      });
    }

    return NextResponse.json(
      { error: "ADCode authentication supports GitHub Device Flow OAuth only." },
      { status: 400 },
    );
  } catch (error) {
    console.error("[ADCode OAuth] Error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to start ADCode GitHub Device Flow" },
      { status: 500 },
    );
  }
}

export async function DELETE(request) {
  try {
    const { searchParams } = new URL(request.url);
    const state = searchParams.get("state") || "";
    const cancelled = cancelAdcodeSession(state);
    return NextResponse.json({ success: true, cancelled });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || "Failed to cancel ADCode auth session" },
      { status: 500 },
    );
  }
}
