import { NextResponse } from "next/server";
import { getOverheadStats, resetOverheadStats } from "open-sse/utils/overheadTracker.js";
import { getCircuitSnapshot, resetCircuits } from "@/sse/services/circuitBreaker.js";
import { listCooldowns } from "@/sse/services/cooldownRegistry.js";
import { getAffinityStats } from "@/sse/services/conversationAffinity.js";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const H = { "Cache-Control": "no-store" };

// Pipeline latency (per phase percentiles) + routing health (breakers, cooldowns,
// affinity cache) in one payload so the dashboard can render a single card.
export async function GET() {
  try {
    return NextResponse.json(
      {
        success: true,
        overhead: getOverheadStats(),
        circuits: getCircuitSnapshot(),
        cooldowns: listCooldowns(),
        affinity: getAffinityStats(),
      },
      { headers: H }
    );
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500, headers: H });
  }
}

// Reset the rolling windows (keeps persisted routing state untouched).
export async function DELETE() {
  try {
    resetOverheadStats();
    resetCircuits();
    return NextResponse.json({ success: true, reset: true }, { headers: H });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500, headers: H });
  }
}
