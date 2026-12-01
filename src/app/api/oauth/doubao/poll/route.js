import { NextResponse } from "next/server";
import { getQrLoginStore } from "@/lib/doubao/qrLogin";
import { doubaoErrorPayload, persistConfirmedSession, sanitizeConnection, toPublicSession } from "@/lib/doubao/connection";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get("sessionId");
  if (!sessionId) return NextResponse.json({ error: "sessionId is required" }, { status: 400 });

  try {
    const store = getQrLoginStore();
    const state = await store.poll(sessionId);

    if (state?.status === "confirmed" && state.credentials) {
      const completed = await persistConfirmedSession(
        store,
        sessionId,
        state,
        url.searchParams.get("name") || undefined
      );
      return NextResponse.json({
        success: true,
        ...toPublicSession(completed),
        connection: sanitizeConnection(completed.connection),
      });
    }

    // Replay after completion without exposing anything except the sanitized
    // connection retained by the server-side store.
    if (state?.status === "completed") {
      return NextResponse.json({ success: true, ...toPublicSession(state), connection: sanitizeConnection(state.connection) });
    }

    return NextResponse.json({ success: true, ...toPublicSession(state) });
  } catch (error) {
    const { status, body } = doubaoErrorPayload(error);
    return NextResponse.json(body, { status });
  }
}
