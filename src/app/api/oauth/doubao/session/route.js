import { NextResponse } from "next/server";
import { getQrLoginStore } from "@/lib/doubao/qrLogin";
import { doubaoErrorPayload } from "@/lib/doubao/connection";

export const dynamic = "force-dynamic";

export async function DELETE(request) {
  const sessionId = new URL(request.url).searchParams.get("sessionId");
  if (!sessionId) return NextResponse.json({ error: "sessionId is required" }, { status: 400 });

  try {
    getQrLoginStore().cancel(sessionId);
    return NextResponse.json({ success: true });
  } catch (error) {
    const { status, body } = doubaoErrorPayload(error);
    return NextResponse.json(body, { status });
  }
}
