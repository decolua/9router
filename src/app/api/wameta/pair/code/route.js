import { NextResponse } from "next/server";
import { sidecarProxy } from "@/lib/wameta/sidecar.js";

export const dynamic = "force-dynamic";

// POST /api/wameta/pair/code — request an 8-character pairing code for the
// given phone number (WhatsApp > Linked devices > Link with phone number).
export async function POST(request) {
  let phone = "";
  try {
    const body = await request.json();
    phone = String(body?.phone || "").replace(/\D/g, "");
  } catch {}
  if (!phone) {
    return NextResponse.json({ status: "error", error: "phone required (digits, country code first)" }, { status: 400 });
  }
  const res = await sidecarProxy("/admin/pair/code", { method: "POST", body: { phone } });
  return NextResponse.json(res.data, { status: res.ok ? 200 : res.status });
}
