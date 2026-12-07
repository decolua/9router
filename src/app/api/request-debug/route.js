import { NextResponse } from "next/server";
import { listRequests, clearRequests } from "@/lib/requestDebug.js";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ entries: listRequests() });
}

export async function DELETE() {
  clearRequests();
  return NextResponse.json({ ok: true });
}
