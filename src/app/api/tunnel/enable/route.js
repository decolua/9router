import { NextResponse } from "next/server";
import { enableTunnel } from "@/lib/tunnel";

export const dynamic = "force-dynamic";
import { getSettings } from "@/lib/localDb";
import { configureTunnelMonitoring } from "@/shared/services/initializeApp";

const DNS_WARMUP_DELAY_MS = 8000;

export async function POST() {
  try {
    // Follow the port the server actually listens on: a standalone preview can
    // run on any PORT, and a hard 20128 leaves the quick tunnel pointed at a
    // dead origin (502 for every public request).
    const result = await enableTunnel(Number(process.env.PORT) || 20128);
    getSettings()
      .then(configureTunnelMonitoring)
      .catch((error) => console.warn("Tunnel monitor start failed:", error.message));
    // Wait for DNS warmup to propagate at Cloudflare edge after tunnel registered
    await new Promise((r) => setTimeout(r, DNS_WARMUP_DELAY_MS));
    return NextResponse.json(result);
  } catch (error) {
    console.error("Tunnel enable error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
