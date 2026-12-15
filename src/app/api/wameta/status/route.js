import { NextResponse } from "next/server";
import { sidecarStatus } from "@/lib/wameta/sidecar.js";

export const dynamic = "force-dynamic";

// GET /api/wameta/status — sidecar + WhatsApp link state for the pairing modal.
export async function GET() {
  const status = await sidecarStatus();
  return NextResponse.json(status);
}
