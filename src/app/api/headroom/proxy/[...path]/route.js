import { NextResponse } from "next/server";
import { fetch as directFetch } from "undici";
import { canAccessLocalOnlyRoute } from "@/dashboardGuard";
import { getSettings } from "@/lib/localDb";
import { approvedHeadroomUrl } from "@/lib/db/repos/settingsRepo.js";

export const dynamic = "force-dynamic";

const DASHBOARD_PREFIX = "/api/headroom/proxy";
const DASHBOARD_PATHS = new Set(["dashboard", "health", "stats", "stats-history", "transformations/feed"]);
const RESPONSE_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };

function failure(error, status) {
  return NextResponse.json({ error }, { status, headers: RESPONSE_HEADERS });
}

function rewriteDashboardHtml(html) {
  return html.replace(
    /fetch\('(?=\/(?:stats|health|stats-history|transformations\/feed))/g,
    `fetch('${DASHBOARD_PREFIX}`,
  );
}

async function proxy(request, { params }) {
  try {
    if (!await canAccessLocalOnlyRoute(request)) return failure("Local only", 403);
    const path = (await params).path?.join("/");
    if (!DASHBOARD_PATHS.has(path)) return failure("Unknown Headroom dashboard path", 404);
    const settings = await getSettings();
    const base = await approvedHeadroomUrl(settings.headroomUrl);
    if (!base) return failure("Headroom URL requires approval", 403);
    const target = new URL(`${base}/${path}`);
    target.search = new URL(request.url).search;
    const response = await directFetch(target, {
      method: request.method,
      redirect: "error",
      signal: request.signal,
    });
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    const dashboard = path === "dashboard" && type === "text/html" && response.ok;
    const headers = new Headers(RESPONSE_HEADERS);
    headers.set("Content-Type", dashboard ? "text/html; charset=utf-8" : type === "text/event-stream" ? type : "application/json");
    const body = dashboard && response.body ? rewriteDashboardHtml(await response.text()) : response.body;
    return new NextResponse(body, { status: response.status, headers });
  } catch {
    return failure("Unable to reach Headroom", 502);
  }
}

export const GET = proxy;
export const HEAD = proxy;
