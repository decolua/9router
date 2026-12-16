import { NextResponse } from "next/server";
import { postWebhook } from "@/lib/alerts.js";

export const dynamic = "force-dynamic";

// POST /api/alerts/test { url } — send a test message to a webhook before saving it
export async function POST(request) {
  const { url } = await request.json().catch(() => ({}));
  const r = await postWebhook(url, "test", "Test alert — webhook is working");
  return NextResponse.json(r, { status: r.ok ? 200 : 400 });
}
