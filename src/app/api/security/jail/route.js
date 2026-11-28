import { NextResponse } from "next/server";
import { getStrikeSnapshot, clearStrikes, noteStrike, listIpBans, unbanIp } from "@/lib/security/ipJail.js";
import { listAbuseEvents, banIp } from "@/lib/db/repos/abuseRepo.js";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const H = { "Cache-Control": "no-store" };

// Jail overview: live strikes, persisted bans, recent abuse trail.
export async function GET() {
  try {
    const [bans, events] = await Promise.all([listIpBans(), listAbuseEvents(100)]);
    return NextResponse.json(
      { success: true, strikes: getStrikeSnapshot(), bans, events },
      { headers: H }
    );
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500, headers: H });
  }
}

// Manual actions: record a strike (auto-jails at the threshold), ban, or release.
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const action = body?.action || "strike";
    if (action === "ban") {
      const ip = String(body?.ip || "").trim();
      if (!ip) return NextResponse.json({ success: false, error: "ip is required" }, { status: 400, headers: H });
      const ban = await banIp({ ip, reason: body?.reason || "manual", durationMs: Number(body?.durationMs) || 1800000, bannedBy: "dashboard" });
      return NextResponse.json({ success: true, ban }, { headers: H });
    }
    if (action === "release") {
      const ip = String(body?.ip || "").trim();
      if (!ip) return NextResponse.json({ success: false, error: "ip is required" }, { status: 400, headers: H });
      await unbanIp(ip);
      clearStrikes(ip);
      return NextResponse.json({ success: true, ip, released: true }, { headers: H });
    }
    if (action === "clear-strikes") {
      clearStrikes(body?.ip ? String(body.ip).trim() : null);
      return NextResponse.json({ success: true, strikes: getStrikeSnapshot() }, { headers: H });
    }
    // default: strike the caller or the given ip
    const ban = await noteStrike(request, {
      type: body?.type || "manual.strike",
      severity: body?.severity || "warn",
      detail: body?.detail || null,
      limit: Number(body?.limit) || undefined,
    });
    return NextResponse.json({ success: true, jailed: Boolean(ban), ban: ban || null }, { headers: H });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500, headers: H });
  }
}
