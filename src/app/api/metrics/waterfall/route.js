import { NextResponse } from "next/server";
import { getOverheadStats, resetOverheadStats } from "open-sse/utils/overheadTracker.js";

export const dynamic = "force-dynamic";

// Canonical pipeline order; unknown phases are appended after these.
const ORDER = ["gate", "provider_select", "upstream_headers", "first_token", "stream", "format"];

export async function GET() {
  const stats = getOverheadStats();
  const names = [...ORDER.filter((n) => stats.phases[n]), ...Object.keys(stats.phases).filter((n) => !ORDER.includes(n))];
  const steps = names.map((phase) => ({ phase, ...stats.phases[phase] }));
  const totalP50 = steps.reduce((sum, s) => sum + (s.p50 || 0), 0);
  return NextResponse.json({ steps, totalP50: Math.round(totalP50 * 10) / 10, samples: stats.samples });
}

// POST clears the reservoir so a freshly deployed build can be measured clean.
export async function POST() {
  return NextResponse.json(resetOverheadStats());
}
