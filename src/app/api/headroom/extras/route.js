import { NextResponse } from "next/server";
import { isHeadroomInstallLog, requireHeadroomExtrasAccess } from "@/dashboardGuard";
import { findPython310, getInstalledHeadroomExtras, HEADROOM_COMPRESSION_EXTRAS } from "@/lib/headroom/detect";
import { installHeadroomExtras, uninstallHeadroomExtras, getInstallLogTail } from "@/lib/headroom/process";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" };

function reply(body, status = 200) {
  return NextResponse.json(body, { status, headers: HEADERS });
}

export async function GET(request) {
  try {
    const denied = await requireHeadroomExtrasAccess(request);
    if (denied) return denied;
    if (isHeadroomInstallLog(request)) return reply({ log: getInstallLogTail() });
    const status = getInstalledHeadroomExtras(findPython310());
    return reply({ available: HEADROOM_COMPRESSION_EXTRAS, ...status });
  } catch {
    return reply({ error: "Unable to read Headroom package information" }, 500);
  }
}

async function updateExtras(request, operation) {
  try {
    const denied = await requireHeadroomExtrasAccess(request);
    if (denied) return denied;
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reply({ error: "Expected JSON" }, 415);
    }
    const body = await request.json().catch(() => null);
    const extras = body?.extras;
    if (!Array.isArray(extras) || extras.length > HEADROOM_COMPRESSION_EXTRAS.length ||
        extras.some(extra => !HEADROOM_COMPRESSION_EXTRAS.includes(extra)) || new Set(extras).size !== extras.length ||
        (operation === uninstallHeadroomExtras && !extras.length)) {
      return reply({ error: "Invalid Headroom extras", code: "INVALID_EXTRAS" }, 400);
    }
    return reply(await operation(extras));
  } catch (error) {
    if (["NO_PYTHON", "NOT_INSTALLED", "INVALID_EXTRAS"].includes(error.code)) {
      return reply({ error: error.message, code: error.code }, 400);
    }
    return reply({ error: "Unable to update Headroom packages. Check the installation log on the 9Router host." }, 500);
  }
}

export function POST(request) {
  return updateExtras(request, installHeadroomExtras);
}

export function DELETE(request) {
  return updateExtras(request, uninstallHeadroomExtras);
}
