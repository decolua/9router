import { NextResponse } from "next/server";
import { listIpBans, banIp, unbanIp } from "@/lib/db/repos/abuseRepo.js";
import { recordSecurityEvent } from "@/lib/db/repos/securityLogRepo.js";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const H = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    const bans = await listIpBans();
    return NextResponse.json({ success: true, count: bans.length, bans }, { headers: H });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500, headers: H });
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const ip = typeof body?.ip === "string" ? body.ip.trim() : "";
    if (!ip) return NextResponse.json({ success: false, error: "ip is required" }, { status: 400, headers: H });
    const durationMs = Number(body?.durationMs) > 0 ? Number(body.durationMs) : 3600000;
    const ban = await banIp({ ip, reason: body?.reason || "manual", durationMs, bannedBy: body?.bannedBy || "dashboard" });
    await recordSecurityEvent({ type: "ip.ban", severity: "warn", ip, path: "/api/security/bans", status: 200, detail: ban.reason });
    return NextResponse.json({ success: true, ban }, { headers: H });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500, headers: H });
  }
}

export async function DELETE(request) {
  try {
    const ip = new URL(request.url).searchParams.get("ip") || (await request.json().catch(() => ({})))?.ip;
    if (!ip) return NextResponse.json({ success: false, error: "ip is required" }, { status: 400, headers: H });
    await unbanIp(ip);
    return NextResponse.json({ success: true, ip, unbanned: true }, { headers: H });
  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500, headers: H });
  }
}
