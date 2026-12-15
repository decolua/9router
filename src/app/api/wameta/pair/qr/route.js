import { NextResponse } from "next/server";
import { sidecarProxy } from "@/lib/wameta/sidecar.js";

export const dynamic = "force-dynamic";

// GET /api/wameta/pair/qr — current WhatsApp QR payload rendered as a PNG data
// URL by the sidecar (whatsmeow rotates the QR roughly every 20s while unlinked).
export async function GET() {
  const res = await sidecarProxy("/admin/pair/qr");
  return NextResponse.json(res.data, { status: res.ok ? 200 : res.status });
}
