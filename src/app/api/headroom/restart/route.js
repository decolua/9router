import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { restartHeadroomProxy } from "@/lib/headroom/process";
import { canAccessLocalOnlyRoute } from "@/dashboardGuard";
import { approvedHeadroomUrl } from "@/lib/db/repos/settingsRepo.js";
import { isLoopbackHeadroomUrl } from "@/lib/headroom/detect";

export const dynamic = "force-dynamic";

function parsePortFromUrl(url) {
  try {
    const u = new URL(url);
    const p = parseInt(u.port, 10);
    if (p > 0 && p < 65536) return p;
  } catch { /* ignore, fall through to default */ }
  return null;
}

export async function POST(request) {
  try {
    if (!await canAccessLocalOnlyRoute(request)) return NextResponse.json({ error: "Local only" }, { status: 403 });
    const settings = await getSettings();
    const url = await approvedHeadroomUrl(settings.headroomUrl);
    if (!url) return NextResponse.json({ error: "Headroom URL requires approval" }, { status: 403 });
    if (!isLoopbackHeadroomUrl(url)) {
      return NextResponse.json({ error: "External Headroom proxies must be started outside 9Router", code: "EXTERNAL_PROXY" }, { status: 400 });
    }
    const port = parsePortFromUrl(url) || 8787;
    const result = await restartHeadroomProxy({
      port,
      codeAware: settings.headroomCodeAware === true,
      kompress: settings.headroomKompress !== false,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    const status = error.code === "NOT_INSTALLED" ? 400 : 500;
    return NextResponse.json({ error: error.message, code: error.code || null }, { status });
  }
}
