import { NextResponse } from "next/server";
import { fetch as directFetch } from "undici";
import { isLocalDashboardRequest, requireDashboardApiAccess } from "@/dashboardGuard";
import { getSettings } from "@/lib/localDb";
import { approveCurrentHeadroomUrl, approvedHeadroomUrl, configuredHeadroomUrl, DEFAULT_HEADROOM_URL } from "@/lib/db/repos/settingsRepo.js";
import { getHeadroomStatus } from "@/lib/headroom/detect";
import { getManagedPid } from "@/lib/headroom/process";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" };

function reply(body, status = 200) {
  return NextResponse.json(body, { status, headers: HEADERS });
}

export async function GET(request) {
  try {
    const denied = await requireDashboardApiAccess(request, HEADERS);
    if (denied) return denied;
    const settings = await getSettings();
    const url = configuredHeadroomUrl(settings.headroomUrl);
    const local = isLocalDashboardRequest(request);
    const info = { url, defaultUrl: DEFAULT_HEADROOM_URL, local };
    if (!url || !await approvedHeadroomUrl(url)) {
      return reply({ ...info, approvalRequired: true, running: false, canStart: false, localUrl: false });
    }
    const status = await getHeadroomStatus(url, directFetch);
    return reply({ ...status, ...info, approvalRequired: false, managedPid: getManagedPid() });
  } catch {
    return reply({ error: "Unable to check Headroom status" }, 500);
  }
}

export async function POST(request) {
  try {
    if (!isLocalDashboardRequest(request)) return reply({ error: "Approve on the 9Router host" }, 403);
    const denied = await requireDashboardApiAccess(request, HEADERS);
    if (denied) return denied;
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reply({ error: "Expected JSON" }, 415);
    }
    const input = await request.json().catch(() => null);
    if (input?.approve !== true || typeof input.url !== "string") return reply({ error: "Confirm the Headroom URL" }, 400);
    if (!await approveCurrentHeadroomUrl(input.url)) {
      return reply({ error: "Headroom URL changed or is invalid. Recheck before approving." }, 409);
    }
    return reply({ success: true });
  } catch {
    return reply({ error: "Unable to save Headroom approval" }, 500);
  }
}
